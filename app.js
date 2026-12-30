(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const paper = $('paper');
  const photos = $('photoLayer');
  const mosaics = $('mosaicLayer');
  const items = $('itemsLayer');
  const photoOverlay = $('photoOverlay');
  const NS = 'http://www.w3.org/2000/svg';

  const ua = navigator.userAgent || '';
  const isIPhone = /iPhone|iPod/.test(ua);
  const isIOS = isIPhone || /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // iPhone / iPad でのメモリ圧迫を抑えるための画像リサイズ上限
  const PHOTO_MAX_EDGE = isIPhone ? 1400 : (isIOS ? 1600 : 2048);
  const DISPLAY_CROP_MAX_EDGE = isIPhone ? 1200 : (isIOS ? 1400 : 1800);
  const MAX_HISTORY = 40;
  // 盤面から削除済みだがUndo用に保持する写真アセット数の上限（撮り直し連打でのOOM防止）
  const MAX_DETACHED_ASSETS = isIPhone ? 3 : 6;

  // モザイク（滑らかなすりガラスぼかし・3形状）
  const MOSAIC_SHAPES = {
    square: { width: 96, height: 96 },
    rect: { width: 156, height: 74 },
    circle: { width: 108, height: 108 }
  };

  let selected = null;
  let idSerial = 0;
  let pairSerial = 0;
  let detachSerial = 0;
  // 写真の実体アセット（assetId -> { id, url, width, height, img, detachedAt }）
  const photoAssets = new Map();
  // 盤面上の写真状態（node -> { id, assetId, cx, cy, baseWidth, baseHeight, scale, rotation, crop, cropUrl, renderToken }）
  const photoStates = new Map();
  // 盤面上のモザイク状態（node -> { id, shape, cx, cy, width, height, scale, rotation }）
  const mosaicStates = new Map();

  let cropTarget = null;
  let interaction = null;
  const fingers = new Map();
  const fingerTargets = new Map();

  // iOS fallback: block the browser's second tap zoom, not two-finger pinching.
  let lastSingleTap = { time: 0, x: 0, y: 0 };
  document.addEventListener('touchend', (event) => {
    if (event.changedTouches.length !== 1 || event.touches.length !== 0) return;
    const touch = event.changedTouches[0];
    const now = performance.now();
    const near = Math.hypot(touch.clientX - lastSingleTap.x, touch.clientY - lastSingleTap.y) < 30;
    if (near && now - lastSingleTap.time < 300 && !event.target.closest('input,textarea,dialog')) {
      event.preventDefault();
      lastSingleTap.time = 0;
    } else {
      lastSingleTap = { time: now, x: touch.clientX, y: touch.clientY };
    }
  }, { passive: false });

  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const normalizeDeg = (deg) => ((deg % 360) + 360) % 360;
  function snapRotationDeg(deg) {
    const norm = normalizeDeg(deg);
    for (const target of [0, 90, 180, 270, 360]) {
      if (Math.abs(norm - target) <= 5) return target % 360;
    }
    return Math.round(norm * 10) / 10;
  }

  function releaseCanvas(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
  }

  function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.88) {
    return new Promise((resolve, reject) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Blob conversion failed'));
        }, type, quality);
        return;
      }
      try {
        const dataUrl = canvas.toDataURL(type, quality);
        const bytes = dataUrlToUint8Array(dataUrl);
        resolve(new Blob([bytes], { type }));
      } catch (err) {
        reject(err);
      }
    });
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, radius);
      return;
    }
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  // iPhone landscape & iPad (incl. 8th gen 1080x810 / 810x1080) template panel toggle.
  // Keep the paper's original logical coordinates (900 x 636.36).
  const templateToggle = $('templateToggle');
  const editor = paper.closest('.editor');
  const paperFrame = $('paperFrame');
  const PAPER_WIDTH = 900;
  const PAPER_HEIGHT = PAPER_WIDTH / (297 / 210);
  function layoutTemplatePanel() {
    if (document.body.classList.contains('is-home')) return;
    const mobile = matchMedia('(max-width: 950px) and (max-height: 500px) and (orientation: landscape)').matches;
    const ipad = matchMedia('(min-width: 700px) and (max-width: 1180px) and (min-height: 501px)').matches;
    const main = document.querySelector('main');
    if (!mobile && !ipad) {
      main.classList.remove('templates-closed');
      paperFrame.style.removeProperty('width');
      paperFrame.style.removeProperty('height');
      paper.style.removeProperty('width');
      paper.style.removeProperty('height');
      paper.style.removeProperty('transform');
      paper.style.removeProperty('transform-origin');
      updateRotateOverlay();
      return;
    }
    const closed = main.classList.contains('templates-closed');
    const padX = ipad ? 28 : 22;
    const padY = ipad ? 24 : 18;
    const availableWidth = Math.max(1, editor.clientWidth - padX);
    // Reserve space for the existing bottom edit buttons (and hint on iPad).
    const actions = editor.querySelector('.edit-actions');
    const hint = editor.querySelector('.hint');
    const hintH = (ipad && hint && getComputedStyle(hint).display !== 'none') ? hint.offsetHeight + 12 : 0;
    const availableHeight = Math.max(1, editor.clientHeight - actions.offsetHeight - hintH - padY);
    const scale = Math.min(availableWidth / PAPER_WIDTH, availableHeight / PAPER_HEIGHT, ipad ? 1.15 : 1);
    paperFrame.style.width = (PAPER_WIDTH * scale) + 'px';
    paperFrame.style.height = (PAPER_HEIGHT * scale) + 'px';
    paper.style.width = PAPER_WIDTH + 'px';
    paper.style.height = PAPER_HEIGHT + 'px';
    paper.style.transformOrigin = 'top left';
    paper.style.transform = `scale(${scale})`;
    templateToggle.textContent = closed ? '◀ テンプレート' : '▶ 閉じる';
    templateToggle.setAttribute('aria-expanded', String(!closed));
    templateToggle.setAttribute('aria-label', closed ? 'テンプレートを開く' : 'テンプレートを閉じる');
    updateRotateOverlay();
  }
  templateToggle.addEventListener('click', () => {
    document.querySelector('main').classList.toggle('templates-closed');
    requestAnimationFrame(layoutTemplatePanel);
  });
  window.addEventListener('resize', () => requestAnimationFrame(layoutTemplatePanel));
  window.addEventListener('orientationchange', () => setTimeout(() => requestAnimationFrame(layoutTemplatePanel), 100));
  requestAnimationFrame(layoutTemplatePanel);
  function paperViewScale() { const r = paper.getBoundingClientRect(); return r.width / (paper.clientWidth || 1); }

  const svg = (tag, attrs = {}) => {
    const node = document.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
    return node;
  };

  // =====================================
  // 回転ハンドル（選択中の写真・モザイクのみ表示・最前面オーバーレイ）
  // =====================================
  const rotateStemSvg = svg('svg', { class: 'rotate-stem' });
  const rotateStemLine = svg('line');
  rotateStemSvg.append(rotateStemLine);
  const rotateHandleBtn = document.createElement('button');
  rotateHandleBtn.type = 'button';
  rotateHandleBtn.className = 'rotate-handle';
  rotateHandleBtn.setAttribute('aria-label', '回転');
  rotateHandleBtn.title = 'ドラッグして回転';
  rotateHandleBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
  const rotateBadge = document.createElement('div');
  rotateBadge.className = 'rotate-badge';
  rotateBadge.hidden = true;
  photoOverlay.append(rotateStemSvg, rotateHandleBtn, rotateBadge);
  photoOverlay.hidden = true;

  function photoVisualSize(state) {
    return {
      w: state.baseWidth * state.crop.w,
      h: state.baseHeight * state.crop.h
    };
  }

  function getRotatableInfo(node) {
    if (!node) return null;
    if (photoStates.has(node)) {
      const state = photoStates.get(node);
      const { w, h } = photoVisualSize(state);
      return { state, w, h, minScale: 0.3, type: 'photo' };
    }
    if (mosaicStates.has(node)) {
      const state = mosaicStates.get(node);
      return { state, w: state.width, h: state.height, minScale: 0.5, type: 'mosaic' };
    }
    return null;
  }

  function applyRotatableTransform(node) {
    const info = getRotatableInfo(node);
    if (!info) return;
    const { state, w, h } = info;
    node.dataset.scale = String(state.scale);
    node.dataset.rotation = String(state.rotation);
    node.style.width = w + 'px';
    node.style.height = h + 'px';
    node.style.left = (state.cx - w / 2) + 'px';
    node.style.top = (state.cy - h / 2) + 'px';
    node.style.transform = `rotate(${state.rotation}deg) scale(${state.scale})`;
  }

  function boundRotatable(node) {
    const info = getRotatableInfo(node);
    if (!info) return;
    const { state, w, h } = info;
    const { w: paperW, h: paperH } = dimensions();
    const sw = w * state.scale;
    const sh = h * state.scale;
    const rad = (state.rotation * Math.PI) / 180;
    const halfW = (Math.abs(sw * Math.cos(rad)) + Math.abs(sh * Math.sin(rad))) / 2;
    const halfH = (Math.abs(sw * Math.sin(rad)) + Math.abs(sh * Math.cos(rad))) / 2;
    const minX = halfW <= paperW / 2 ? halfW : paperW - halfW;
    const maxX = halfW <= paperW / 2 ? paperW - halfW : halfW;
    const minY = halfH <= paperH / 2 ? halfH : paperH - halfH;
    const maxY = halfH <= paperH / 2 ? paperH - halfH : halfH;
    state.cx = clamp(state.cx, Math.min(minX, maxX), Math.max(minX, maxX));
    state.cy = clamp(state.cy, Math.min(minY, maxY), Math.max(minY, maxY));
    applyRotatableTransform(node);
  }

  function updateRotateOverlay(showAngle = false) {
    const info = selected && selected.isConnected ? getRotatableInfo(selected) : null;
    if (!info) {
      photoOverlay.hidden = true;
      rotateBadge.hidden = true;
      return;
    }
    const { state, h } = info;
    const { w: paperW, h: paperH } = dimensions();
    const sh = h * state.scale;
    const rad = (state.rotation * Math.PI) / 180;
    const dirX = Math.sin(rad);
    const dirY = -Math.cos(rad);
    const edgeX = clamp(state.cx + dirX * (sh / 2), 8, Math.max(8, paperW - 8));
    const edgeY = clamp(state.cy + dirY * (sh / 2), 8, Math.max(8, paperH - 8));
    const handleX = clamp(state.cx + dirX * (sh / 2 + 28), 22, Math.max(22, paperW - 22));
    const handleY = clamp(state.cy + dirY * (sh / 2 + 28), 22, Math.max(22, paperH - 22));

    rotateStemLine.setAttribute('x1', edgeX);
    rotateStemLine.setAttribute('y1', edgeY);
    rotateStemLine.setAttribute('x2', handleX);
    rotateStemLine.setAttribute('y2', handleY);
    rotateHandleBtn.style.left = handleX + 'px';
    rotateHandleBtn.style.top = handleY + 'px';

    if (showAngle) {
      rotateBadge.textContent = `${Math.round(state.rotation)}°`;
      rotateBadge.style.left = clamp(handleX, 34, Math.max(34, paperW - 34)) + 'px';
      rotateBadge.style.top = Math.max(26, handleY - 18) + 'px';
      rotateBadge.hidden = false;
    } else {
      rotateBadge.hidden = true;
    }
    photoOverlay.hidden = false;
  }

  // =====================================
  // 軽量状態ベースの Undo / Redo 履歴管理
  // （outerHTML や PNG Data URL を保持せず、座標・scale・回転角・crop・参照IDのみ保持）
  // =====================================
  const history = [];
  let historyIndex = -1;
  let restoring = false;

  function isFullCrop(crop) {
    return crop.x === 0 && crop.y === 0 && crop.w === 1 && crop.h === 1;
  }

  function revokePhotoNodeCropUrl(state) {
    if (state && state.cropUrl) {
      URL.revokeObjectURL(state.cropUrl);
      state.cropUrl = null;
    }
  }

  function pruneUnusedPhotoAssets() {
    const activeIds = new Set();
    for (const state of photoStates.values()) activeIds.add(state.assetId);

    const referencedIds = new Set(activeIds);
    for (const entry of history) {
      for (const p of entry.photos) referencedIds.add(p.assetId);
    }

    // 履歴のどこからも参照されていないアセットを即時解放
    for (const [assetId, asset] of photoAssets.entries()) {
      if (!referencedIds.has(assetId)) {
        URL.revokeObjectURL(asset.url);
        asset.img.onload = null;
        asset.img.onerror = null;
        asset.img.removeAttribute('src');
        photoAssets.delete(assetId);
      }
    }

    // 削除済み（非表示）のまま履歴に残るアセットが増えすぎないよう古い順で上限管理
    const detached = [];
    for (const [assetId, asset] of photoAssets.entries()) {
      if (!activeIds.has(assetId)) {
        if (!asset.detachedAt) asset.detachedAt = ++detachSerial;
        detached.push(asset);
      } else {
        asset.detachedAt = 0;
      }
    }
    if (detached.length > MAX_DETACHED_ASSETS) {
      detached.sort((a, b) => a.detachedAt - b.detachedAt);
      const excess = detached.length - MAX_DETACHED_ASSETS;
      for (let i = 0; i < excess; i++) {
        const asset = detached[i];
        URL.revokeObjectURL(asset.url);
        asset.img.onload = null;
        asset.img.onerror = null;
        asset.img.removeAttribute('src');
        photoAssets.delete(asset.id);
      }
    }
  }

  function roundNum(n) {
    return Math.round(n * 100) / 100;
  }

  function snapshot() {
    const photoData = [...photos.children].map((node) => {
      const state = photoStates.get(node);
      if (!state) return null;
      return {
        id: state.id,
        assetId: state.assetId,
        cx: roundNum(state.cx),
        cy: roundNum(state.cy),
        baseWidth: roundNum(state.baseWidth),
        baseHeight: roundNum(state.baseHeight),
        scale: roundNum(state.scale),
        rotation: roundNum(state.rotation),
        crop: {
          x: roundNum(state.crop.x),
          y: roundNum(state.crop.y),
          w: roundNum(state.crop.w),
          h: roundNum(state.crop.h)
        }
      };
    }).filter(Boolean);

    const mosaicData = [...mosaics.children].map((node) => {
      const state = mosaicStates.get(node);
      if (!state) return null;
      return {
        id: state.id,
        shape: state.shape,
        cx: roundNum(state.cx),
        cy: roundNum(state.cy),
        scale: roundNum(state.scale),
        rotation: roundNum(state.rotation)
      };
    }).filter(Boolean);

    const itemData = [...items.children].map((node) => {
      if (node.classList.contains('arrow') && node.points) {
        return {
          kind: node.classList.contains('attached-arrow') ? 'attached-arrow' : 'arrow',
          pairId: node.dataset.pair || '',
          points: {
            x1: roundNum(node.points.x1),
            y1: roundNum(node.points.y1),
            x2: roundNum(node.points.x2),
            y2: roundNum(node.points.y2)
          }
        };
      }
      return {
        kind: node.classList.contains('attached-label')
          ? 'attached-label'
          : (node.classList.contains('note') ? 'note' : 'label'),
        pairId: node.dataset.pair || '',
        text: node.textContent || '',
        x: roundNum(parseFloat(node.style.left) || 0),
        y: roundNum(parseFloat(node.style.top) || 0),
        scale: roundNum(scaleOf(node))
      };
    });

    return { photos: photoData, mosaics: mosaicData, items: itemData };
  }

  function snapshotKey(state) {
    return JSON.stringify(state);
  }

  function updateHistoryButtons() {
    $('undo').disabled = historyIndex <= 0;
    $('redo').disabled = historyIndex >= history.length - 1;
  }

  function recordHistory() {
    if (restoring) return;
    const next = snapshot();
    if (historyIndex >= 0 && snapshotKey(history[historyIndex]) === snapshotKey(next)) {
      pruneUnusedPhotoAssets();
      return;
    }
    history.splice(historyIndex + 1);
    history.push(next);
    if (history.length > MAX_HISTORY) history.shift();
    historyIndex = history.length - 1;
    updateHistoryButtons();
    pruneUnusedPhotoAssets();
  }

  function createArrowElement({ attached = false, pairId = '', points }) {
    const node = svg('svg', { class: attached ? 'arrow attached-arrow' : 'arrow', width: '100%', height: '100%' });
    node.style.left = '0';
    node.style.top = '0';
    node.style.width = '100%';
    node.style.height = '100%';
    if (pairId) node.dataset.pair = pairId;
    node.points = { ...points };
    node.append(svg('path', { class: 'outline', fill: 'none', stroke: 'white', 'stroke-width': 11, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    node.append(svg('path', { class: 'ink', fill: 'none', stroke: '#111', 'stroke-width': 5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    node.append(svg('line', { class: 'hit' }));
    for (const end of ['start', 'end']) node.append(svg('circle', { class: 'handle', r: 10, 'data-end': end }));
    return node;
  }

  function createMosaicNode({ shape = 'square', id, cx, cy, scale = 1, rotation = 0 } = {}) {
    const safeShape = shape in MOSAIC_SHAPES ? shape : 'square';
    const spec = MOSAIC_SHAPES[safeShape];
    const node = document.createElement('div');
    node.className = 'mosaic' + (safeShape === 'circle' ? ' mosaic-circle' : '');
    node.dataset.mosaic = safeShape;
    node.dataset.id = id || ('mosaic-' + (++idSerial));
    const state = {
      id: node.dataset.id,
      shape: safeShape,
      cx: typeof cx === 'number' ? cx : paper.clientWidth / 2,
      cy: typeof cy === 'number' ? cy : paper.clientHeight / 2,
      width: spec.width,
      height: spec.height,
      scale,
      rotation
    };
    mosaicStates.set(node, state);
    mosaics.append(node);
    applyRotatableTransform(node);
    return node;
  }

  function restoreHistory(state) {
    restoring = true;
    select(null);

    // 既存写真ノードが保持しているクロップ用 Object URL を必ず解放
    for (const existingState of photoStates.values()) {
      revokePhotoNodeCropUrl(existingState);
    }
    photos.replaceChildren();
    mosaics.replaceChildren();
    items.replaceChildren();
    photoStates.clear();
    mosaicStates.clear();

    for (const entry of state.photos) {
      const asset = photoAssets.get(entry.assetId);
      if (!asset) continue;
      asset.detachedAt = 0;
      const node = document.createElement('img');
      node.className = 'photo';
      node.alt = '配置写真';
      node.draggable = false;
      photos.append(node);
      photoStates.set(node, {
        id: entry.id || ('photo-' + (++idSerial)),
        assetId: entry.assetId,
        cx: entry.cx,
        cy: entry.cy,
        baseWidth: entry.baseWidth,
        baseHeight: entry.baseHeight,
        scale: entry.scale,
        rotation: entry.rotation || 0,
        crop: { ...entry.crop },
        cropUrl: null,
        renderToken: 0
      });
      displayPhoto(node, { selectAfter: false });
    }

    for (const entry of state.mosaics) {
      createMosaicNode({
        shape: entry.shape,
        id: entry.id,
        cx: entry.cx,
        cy: entry.cy,
        scale: entry.scale || 1,
        rotation: entry.rotation || 0
      });
    }

    for (const entry of state.items) {
      let node;
      if (entry.kind === 'arrow' || entry.kind === 'attached-arrow') {
        node = createArrowElement({
          attached: entry.kind === 'attached-arrow',
          pairId: entry.pairId,
          points: entry.points
        });
        items.append(node);
        if (entry.kind === 'arrow') drawArrow(node);
      } else {
        node = document.createElement('div');
        node.className = 'item'
          + (entry.kind === 'note' ? ' note' : '')
          + (entry.kind === 'attached-label' ? ' attached-label' : '');
        if (entry.pairId) node.dataset.pair = entry.pairId;
        node.textContent = entry.text;
        node.dataset.scale = String(entry.scale || 1);
        node.style.left = entry.x + 'px';
        node.style.top = entry.y + 'px';
        node.style.transform = `scale(${entry.scale || 1})`;
        items.append(node);
      }
    }

    items.querySelectorAll('.attached-arrow').forEach(drawAttachedArrow);
    $('empty').hidden = photoStates.size > 0;
    restoring = false;
    updateRotateOverlay();
    updateHistoryButtons();
    pruneUnusedPhotoAssets();
  }

  $('undo').onclick = () => { if (historyIndex > 0) restoreHistory(history[--historyIndex]); };
  $('redo').onclick = () => { if (historyIndex < history.length - 1) restoreHistory(history[++historyIndex]); };

  function select(node) {
    document.querySelectorAll('.selected').forEach((el) => el.classList.remove('selected'));
    selected = node;
    if (node) {
      node.classList.add('selected');
      if (node.classList.contains('attached-label')) {
        const arrow = getPair(node);
        if (arrow) arrow.classList.add('selected');
      }
    }
    updateRotateOverlay();
  }

  function dimensions() { return { w: paper.clientWidth || PAPER_WIDTH, h: paper.clientHeight || PAPER_HEIGHT }; }
  function scaleOf(node) {
    const info = getRotatableInfo(node);
    if (info) return info.state.scale;
    return Number(node.dataset.scale || 1);
  }

  function scaleNode(node, value) {
    const info = getRotatableInfo(node);
    if (info) {
      info.state.scale = clamp(value, info.minScale, 3);
      applyRotatableTransform(node);
      boundRotatable(node);
      updateRotateOverlay();
      return;
    }
    const previous = scaleOf(node);
    const scale = clamp(value, 0.5, 3);
    const arrow = node.classList.contains('attached-label') ? getPair(node) : null;
    // Scale the arrow tip about the label's visible centre, preserving its direction.
    const centreX = (parseFloat(node.style.left) || 0) + node.offsetWidth * previous / 2;
    const centreY = (parseFloat(node.style.top) || 0) + node.offsetHeight * previous / 2;
    const tip = arrow && arrow.points ? { x: arrow.points.x2, y: arrow.points.y2 } : null;
    node.dataset.scale = String(scale);
    node.style.transform = `scale(${scale})`;
    boundNode(node);
    if (tip) {
      const newX = (parseFloat(node.style.left) || 0) + node.offsetWidth * scale / 2;
      const newY = (parseFloat(node.style.top) || 0) + node.offsetHeight * scale / 2;
      arrow.points.x2 = newX + (tip.x - centreX) * scale / previous;
      arrow.points.y2 = newY + (tip.y - centreY) * scale / previous;
    }
    if (node.dataset.pair) updatePair(node);
  }

  function boundNode(node) {
    if (getRotatableInfo(node)) {
      boundRotatable(node);
      return;
    }
    const { w, h } = dimensions(), s = scaleOf(node);
    node.style.left = clamp(parseFloat(node.style.left) || 0, 0, Math.max(0, w - node.offsetWidth * s)) + 'px';
    node.style.top = clamp(parseFloat(node.style.top) || 0, 0, Math.max(0, h - node.offsetHeight * s)) + 'px';
  }

  function place(node, layer) {
    layer.append(node);
    node.dataset.scale = '1';
    node.style.transform = 'scale(1)';
    node.style.left = Math.max(0, (paper.clientWidth - node.offsetWidth) / 2) + 'px';
    node.style.top = Math.max(0, (paper.clientHeight - node.offsetHeight) / 2) + 'px';
    select(node);
  }

  document.querySelectorAll('.options').forEach((group) => {
    let categoryIndex = -1;
    [...group.children].forEach((child) => {
      if (child.classList.contains('category')) categoryIndex++;
      else if (child.tagName === 'BUTTON' && categoryIndex >= 0) child.classList.add('category-color-' + categoryIndex);
    });
  });

  document.querySelectorAll('[data-text],[data-note]').forEach((button) => {
    button.addEventListener('click', () => {
      if (button.dataset.attached) { insertAttachedLabel(button.dataset.text); recordHistory(); return; }
      const node = document.createElement('div');
      node.className = 'item' + (button.dataset.note ? ' note' : '');
      node.textContent = button.dataset.text || button.dataset.note;
      place(node, items);
      recordHistory();
    });
  });

  document.querySelectorAll('[data-mosaic]').forEach((button) => {
    button.addEventListener('click', () => {
      const node = createMosaicNode({ shape: button.dataset.mosaic });
      boundRotatable(node);
      select(node);
      recordHistory();
    });
  });

  // Positioning supplies are inserted as a single label-and-arrow unit.
  document.querySelectorAll('.options .category').forEach((category) => {
    if (category.textContent.trim() !== 'ポジショニング用品') return;
    category.textContent = 'ポジショニング用品（＋矢印）';
    let next = category.nextElementSibling;
    while (next && !next.classList.contains('category')) {
      if (next.matches('button[data-text]')) {
        next.dataset.attached = '1';
      }
      next = next.nextElementSibling;
    }
  });

  function drawArrow(node) {
    const { x1, y1, x2, y2 } = node.points;
    const dx = x2 - x1, dy = y2 - y1, length = Math.hypot(dx, dy) || 1;
    const ux = dx / length, uy = dy / length;
    const wing = 15, back = 20;
    const p1 = `${x2 - back * ux - wing * uy},${y2 - back * uy + wing * ux}`;
    const p2 = `${x2 - back * ux + wing * uy},${y2 - back * uy - wing * ux}`;
    const shape = `M ${x1} ${y1} L ${x2} ${y2} L ${p1} M ${x2} ${y2} L ${p2}`;
    node.querySelectorAll('.outline,.ink').forEach((el) => el.setAttribute('d', shape));
    const hit = node.querySelector('.hit');
    hit.setAttribute('x1', x1); hit.setAttribute('y1', y1);
    hit.setAttribute('x2', x2); hit.setAttribute('y2', y2);
    [['start', x1, y1], ['end', x2, y2]].forEach(([name, x, y]) => {
      const handle = node.querySelector(`[data-end="${name}"]`);
      handle.setAttribute('cx', x); handle.setAttribute('cy', y);
    });
  }

  function getPair(node) {
    return [...items.children].find((el) => el !== node && el.dataset.pair && el.dataset.pair === node.dataset.pair);
  }

  function roundedBorderPoint(label, tipX, tipY) {
    const scale = scaleOf(label), x = parseFloat(label.style.left) || 0, y = parseFloat(label.style.top) || 0;
    const w = label.offsetWidth * scale, h = label.offsetHeight * scale;
    const cx = x + w / 2, cy = y + h / 2;
    let dx = tipX - cx, dy = tipY - cy;
    if (Math.hypot(dx, dy) < 0.001) { dx = 1; dy = -1; }
    const len = Math.hypot(dx, dy); dx /= len; dy /= len;
    const r = Math.min(5 * scale, w / 2, h / 2);
    function inside(t) {
      const px = Math.abs(dx * t), py = Math.abs(dy * t);
      const qx = Math.max(px - (w / 2 - r), 0), qy = Math.max(py - (h / 2 - r), 0);
      return px <= w / 2 && py <= h / 2 && qx * qx + qy * qy <= r * r + 1e-6;
    }
    let lo = 0, hi = Math.hypot(w, h) + 1;
    for (let i = 0; i < 35; i++) {
      const mid = (lo + hi) / 2;
      if (inside(mid)) lo = mid; else hi = mid;
    }
    return { x: cx + dx * lo, y: cy + dy * lo };
  }

  function drawAttachedArrow(arrow) {
    const label = getPair(arrow);
    if (!label || !arrow.points) return;
    const start = roundedBorderPoint(label, arrow.points.x2, arrow.points.y2);
    arrow.points.x1 = start.x;
    arrow.points.y1 = start.y;
    drawArrow(arrow);
  }

  function updatePair(label) {
    const arrow = getPair(label);
    if (arrow && arrow.points) drawAttachedArrow(arrow);
  }

  function insertAttachedLabel(text) {
    const label = document.createElement('div');
    label.className = 'item attached-label';
    label.textContent = text;
    label.dataset.pair = 'pair-' + (++pairSerial) + '-' + Date.now();
    place(label, items);
    const x = parseFloat(label.style.left) + label.offsetWidth / 2;
    const y = parseFloat(label.style.top) + label.offsetHeight / 2;
    const edge = roundedBorderPoint(label, x + 1000, y - 1000);
    const arrow = createArrowElement({
      attached: true,
      pairId: label.dataset.pair,
      points: { x1: edge.x, y1: edge.y, x2: edge.x + 80 / Math.SQRT2, y2: edge.y - 80 / Math.SQRT2 }
    });
    items.insertBefore(arrow, label);
    drawAttachedArrow(arrow);
    select(arrow);
  }

  document.querySelectorAll('[data-arrow]').forEach((button) => button.addEventListener('click', () => {
    const { w, h } = dimensions(), cx = w / 2, cy = h / 2;
    const vectors = { right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1] };
    const [dx, dy] = vectors[button.dataset.arrow];
    const node = createArrowElement({
      attached: false,
      points: { x1: cx - dx * 55, y1: cy - dy * 55, x2: cx + dx * 55, y2: cy + dy * 55 }
    });
    items.append(node);
    drawArrow(node);
    select(node);
    recordHistory();
  }));

  function pointerPosition(event) {
    const r = paper.getBoundingClientRect();
    const factor = paperViewScale();
    return { x: (event.clientX - r.left) / factor, y: (event.clientY - r.top) / factor };
  }

  paper.addEventListener('pointerdown', (event) => {
    const point = pointerPosition(event);

    // 最優先: 選択中の写真・モザイクの回転ハンドル
    const selectedRotatable = getRotatableInfo(selected);
    if (event.target.closest('.rotate-handle') && selectedRotatable) {
      const state = selectedRotatable.state;
      const startAngle = Math.atan2(point.y - state.cy, point.x - state.cx);
      interaction = {
        node: selected,
        id: event.pointerId,
        mode: 'rotate',
        startAngle,
        startRotation: state.rotation
      };
      fingers.set(event.pointerId, point);
      fingerTargets.set(event.pointerId, rotateHandleBtn);
      event.target.setPointerCapture(event.pointerId);
      updateRotateOverlay(true);
      event.preventDefault();
      return;
    }

    const arrow = event.target.closest('.arrow');
    const node = arrow || event.target.closest('.item,.mosaic,.photo');
    if (!node) { select(null); return; }
    select(node);

    const handle = event.target.closest('.handle');
    const rotatable = getRotatableInfo(node);
    if (arrow) {
      interaction = {
        node,
        id: event.pointerId,
        mode: arrow.classList.contains('attached-arrow') ? 'end' : (handle ? handle.dataset.end : 'arrow'),
        x: point.x,
        y: point.y,
        original: { ...node.points }
      };
    } else if (rotatable) {
      interaction = {
        node,
        id: event.pointerId,
        mode: 'move-rotatable',
        startX: point.x,
        startY: point.y,
        startCx: rotatable.state.cx,
        startCy: rotatable.state.cy
      };
    } else {
      const rect = node.getBoundingClientRect();
      interaction = {
        node,
        id: event.pointerId,
        mode: 'move',
        dx: (event.clientX - rect.left) / paperViewScale(),
        dy: (event.clientY - rect.top) / paperViewScale(),
        lastX: point.x,
        lastY: point.y
      };
    }

    fingers.set(event.pointerId, point);
    fingerTargets.set(event.pointerId, node);
    event.target.setPointerCapture(event.pointerId);

    if (fingers.size === 2) {
      const [a, b] = [...fingers.values()];
      const targets = [...fingerTargets.values()];
      const owner = (el) => el && el.classList && el.classList.contains('attached-arrow') ? getPair(el) : el;
      const first = owner(targets[0]), second = owner(targets[1]);
      if (first && first === second && first !== rotateHandleBtn && !first.points) {
        interaction = {
          node: first,
          mode: 'pinch',
          distance: Math.hypot(a.x - b.x, a.y - b.y),
          scale: scaleOf(first)
        };
        select(first);
      }
    }
    event.preventDefault();
  });

  paper.addEventListener('pointermove', (event) => {
    if (!fingers.has(event.pointerId) || !interaction) return;
    const point = pointerPosition(event);
    fingers.set(event.pointerId, point);
    const { node, mode } = interaction;

    if (mode === 'rotate' && interaction.id === event.pointerId) {
      const info = getRotatableInfo(node);
      if (!info) return;
      const currentAngle = Math.atan2(point.y - info.state.cy, point.x - info.state.cx);
      const deltaDeg = ((currentAngle - interaction.startAngle) * 180) / Math.PI;
      info.state.rotation = snapRotationDeg(interaction.startRotation + deltaDeg);
      applyRotatableTransform(node);
      updateRotateOverlay(true);
      return;
    }

    if (mode !== 'pinch') {
      const r = paper.getBoundingClientRect();
      const outside = event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
      if (outside) {
        if (!dragGhost) {
          dragGhost = document.createElement('div');
          dragGhost.className = 'drag-ghost';
          dragGhost.textContent = photoStates.has(node)
            ? '写真'
            : node.classList.contains('mosaic')
              ? 'モザイク'
              : node.points
                ? '矢印'
                : node.textContent.slice(0, 30);
          document.body.append(dragGhost);
        }
        dragGhost.style.left = (event.clientX + 12) + 'px';
        dragGhost.style.top = (event.clientY + 12) + 'px';
        $('trashDrop').classList.toggle('drag-target', overTrash(event.clientX, event.clientY));
        return;
      }
      removeGhost();
    }

    if (mode === 'pinch' && fingers.size === 2) {
      const [a, b] = [...fingers.values()];
      if (interaction.distance > 0) {
        scaleNode(node, interaction.scale * Math.hypot(a.x - b.x, a.y - b.y) / interaction.distance);
      }
    } else if (mode === 'move-rotatable' && interaction.id === event.pointerId) {
      const info = getRotatableInfo(node);
      if (!info) return;
      info.state.cx = interaction.startCx + (point.x - interaction.startX);
      info.state.cy = interaction.startCy + (point.y - interaction.startY);
      boundRotatable(node);
      updateRotateOverlay();
    } else if (mode === 'move' && interaction.id === event.pointerId) {
      const r = paper.getBoundingClientRect(), s = scaleOf(node);
      node.style.left = clamp((event.clientX - r.left) / paperViewScale() - interaction.dx, 0, Math.max(0, paper.clientWidth - node.offsetWidth * s)) + 'px';
      node.style.top = clamp((event.clientY - r.top) / paperViewScale() - interaction.dy, 0, Math.max(0, paper.clientHeight - node.offsetHeight * s)) + 'px';
      if (node.dataset.pair) {
        const pair = getPair(node);
        if (pair && pair.points) {
          pair.points.x2 += point.x - interaction.lastX;
          pair.points.y2 += point.y - interaction.lastY;
          drawAttachedArrow(pair);
        }
        interaction.lastX = point.x;
        interaction.lastY = point.y;
      }
    } else if (interaction.id === event.pointerId && node.points) {
      const dx = point.x - interaction.x, dy = point.y - interaction.y;
      if (mode === 'arrow') {
        node.points = {
          x1: interaction.original.x1 + dx,
          y1: interaction.original.y1 + dy,
          x2: interaction.original.x2 + dx,
          y2: interaction.original.y2 + dy
        };
      } else {
        node.points[mode === 'start' ? 'x1' : 'x2'] = clamp(point.x, 0, paper.clientWidth);
        node.points[mode === 'start' ? 'y1' : 'y2'] = clamp(point.y, 0, paper.clientHeight);
      }
      if (node.classList.contains('attached-arrow')) drawAttachedArrow(node);
      else drawArrow(node);
    }
  });

  let dragGhost = null;
  function removeGhost() {
    if (dragGhost) dragGhost.remove();
    dragGhost = null;
    $('trashDrop').classList.remove('drag-target');
  }
  function overTrash(x, y) {
    const r = $('trashDrop').getBoundingClientRect();
    return x >= r.left - 10 && x <= r.right + 10 && y >= r.top - 10 && y <= r.bottom + 10;
  }

  function endPointer(event) {
    if (interaction && interaction.node) {
      if (interaction.mode === 'rotate') {
        if (interaction.node.isConnected) {
          boundRotatable(interaction.node);
          updateRotateOverlay(false);
        }
      } else if (interaction.mode !== 'pinch') {
        if (overTrash(event.clientX, event.clientY)) {
          select(interaction.node);
          $('remove').click();
        } else if (interaction.node.isConnected && !interaction.node.points) {
          boundNode(interaction.node);
          if (getRotatableInfo(interaction.node)) updateRotateOverlay();
        }
      }
    }
    removeGhost();
    fingers.delete(event.pointerId);
    fingerTargets.delete(event.pointerId);
    if (fingers.size < 2) interaction = null;
    if (fingers.size === 0) recordHistory();
  }
  ['pointerup', 'pointercancel'].forEach((name) => paper.addEventListener(name, endPointer));

  const textDialog = $('textDialog');
  function openText() {
    if (!selected || !selected.classList.contains('item')) return;
    $('textInput').value = selected.textContent;
    textDialog.showModal();
  }
  $('editButton').onclick = openText;
  $('freeText').onclick = () => {
    const node = document.createElement('div');
    node.className = 'item';
    node.textContent = '';
    place(node, items);
    openText();
    textDialog.addEventListener('close', () => {
      if (!node.textContent.trim()) {
        node.remove();
        select(null);
        recordHistory();
      }
    }, { once: true });
  };
  $('trashDrop').onclick = () => $('remove').click();
  items.addEventListener('dblclick', (event) => {
    if (event.target.closest('.item')) {
      select(event.target.closest('.item'));
      openText();
    }
  });
  $('textCancel').onclick = () => textDialog.close();
  $('textApply').onclick = () => {
    if (selected && $('textInput').value.trim()) {
      selected.textContent = $('textInput').value;
      if (selected.dataset.pair) updatePair(selected);
    }
    textDialog.close();
    recordHistory();
  };
  $('minus').onclick = () => {
    if (selected && !selected.points) {
      scaleNode(selected, scaleOf(selected) / 1.15);
      recordHistory();
    }
  };
  $('plus').onclick = () => {
    if (selected && !selected.points) {
      scaleNode(selected, scaleOf(selected) * 1.15);
      recordHistory();
    }
  };

  function deletePhoto(node) {
    const state = photoStates.get(node);
    if (!state) return;
    revokePhotoNodeCropUrl(state);
    photoStates.delete(node);
    node.remove();
    const asset = photoAssets.get(state.assetId);
    if (asset) {
      const stillActive = [...photoStates.values()].some((s) => s.assetId === state.assetId);
      if (!stillActive) asset.detachedAt = ++detachSerial;
    }
    $('empty').hidden = photoStates.size > 0;
    if (selected === node) select(null);
    recordHistory();
  }

  $('remove').onclick = () => {
    if (!selected) return;
    if (photoStates.has(selected)) {
      deletePhoto(selected);
    } else if (mosaicStates.has(selected)) {
      mosaicStates.delete(selected);
      selected.remove();
      select(null);
      recordHistory();
    } else {
      const pair = selected.dataset.pair ? getPair(selected) : null;
      if (pair) pair.remove();
      selected.remove();
      select(null);
      recordHistory();
    }
  };

  $('clear').onclick = () => {
    mosaicStates.clear();
    mosaics.replaceChildren();
    items.replaceChildren();
    if (!photoStates.has(selected)) select(null);
    recordHistory();
  };

  // =====================================
  // 写真読み込み（上限リサイズ＋Object URL管理）＆表示反映
  // =====================================
  function displayPhoto(node, { selectAfter = true } = {}) {
    const state = photoStates.get(node);
    if (!state) return;
    const asset = photoAssets.get(state.assetId);
    if (!asset) return;

    applyRotatableTransform(node);
    boundRotatable(node);
    if (selectAfter) select(node);
    else if (selected === node) updateRotateOverlay();
    $('empty').hidden = true;

    const token = ++state.renderToken;
    // 未トリミングならリサイズ済み元アセットの Object URL をそのまま使用（追加Canvas/メモリ消費ゼロ）
    if (isFullCrop(state.crop)) {
      revokePhotoNodeCropUrl(state);
      node.src = asset.url;
      return;
    }

    // トリミング時は表示解像度上限内で Canvas 描画 → Blob URL 化（巨大 PNG Data URL を作らない）
    const srcW = asset.img.naturalWidth || asset.width;
    const srcH = asset.img.naturalHeight || asset.height;
    const cropPxW = Math.max(1, Math.round(srcW * state.crop.w));
    const cropPxH = Math.max(1, Math.round(srcH * state.crop.h));
    const shrink = Math.min(1, DISPLAY_CROP_MAX_EDGE / Math.max(cropPxW, cropPxH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(cropPxW * shrink));
    canvas.height = Math.max(1, Math.round(cropPxH * shrink));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(
      asset.img,
      srcW * state.crop.x, srcH * state.crop.y,
      srcW * state.crop.w, srcH * state.crop.h,
      0, 0, canvas.width, canvas.height
    );

    canvasToBlob(canvas, 'image/jpeg', 0.9)
      .then((blob) => {
        releaseCanvas(canvas);
        const url = URL.createObjectURL(blob);
        if (!node.isConnected || photoStates.get(node) !== state || state.renderToken !== token) {
          URL.revokeObjectURL(url);
          return;
        }
        const prevCropUrl = state.cropUrl;
        state.cropUrl = url;
        node.src = url;
        if (prevCropUrl) URL.revokeObjectURL(prevCropUrl);
      })
      .catch(() => {
        releaseCanvas(canvas);
      });
  }

  function loadAndResizePhotoAsset(file) {
    return new Promise((resolve, reject) => {
      const rawUrl = URL.createObjectURL(file);
      const rawImg = new Image();
      rawImg.onload = async () => {
        let canvas = null;
        let assetUrl = null;
        try {
          const nw = rawImg.naturalWidth;
          const nh = rawImg.naturalHeight;
          if (!nw || !nh) throw new Error('Invalid image dimensions');
          const ratio = Math.min(1, PHOTO_MAX_EDGE / Math.max(nw, nh));
          const targetW = Math.max(1, Math.round(nw * ratio));
          const targetH = Math.max(1, Math.round(nh * ratio));

          canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.drawImage(rawImg, 0, 0, targetW, targetH);

          // ハンドラを外してから元ファイルの Object URL を即解放（src='' は onerror を誘発するため使わない）
          rawImg.onload = null;
          rawImg.onerror = null;
          URL.revokeObjectURL(rawUrl);

          const blob = await canvasToBlob(canvas, 'image/jpeg', 0.88);
          releaseCanvas(canvas);
          canvas = null;

          assetUrl = URL.createObjectURL(blob);
          const assetImg = new Image();
          await new Promise((res, rej) => {
            assetImg.onload = () => {
              assetImg.onload = null;
              assetImg.onerror = null;
              res();
            };
            assetImg.onerror = () => {
              assetImg.onload = null;
              assetImg.onerror = null;
              rej(new Error('Asset decode failed'));
            };
            assetImg.src = assetUrl;
          });

          const id = 'asset-' + (++idSerial);
          const asset = {
            id,
            url: assetUrl,
            width: targetW,
            height: targetH,
            img: assetImg,
            detachedAt: 0
          };
          photoAssets.set(id, asset);
          resolve(asset);
        } catch (err) {
          URL.revokeObjectURL(rawUrl);
          if (assetUrl) URL.revokeObjectURL(assetUrl);
          releaseCanvas(canvas);
          reject(err);
        }
      };
      rawImg.onerror = () => {
        URL.revokeObjectURL(rawUrl);
        reject(new Error('Image load failed'));
      };
      rawImg.src = rawUrl;
    });
  }

  let pendingHomeCamera = false;
  const homeScreen = $('homeScreen');
  const homeLogoStage = $('homeLogoStage');
  const homeCushionLayer = homeLogoStage ? homeLogoStage.querySelector('.home-logo-cushion') : null;
  const homeCushionHit = $('homeCushionHit');
  const homeLogoFallbackImg = $('homeLogoFallbackImg');
  const homeLogoFallbackText = $('homeLogoFallbackText');
  const homeStartBtn = $('homeStartBtn');
  const homeCameraBtn = $('homeCameraBtn');
  const homeGuideBtn = $('homeGuideBtn');
  const homeMenuBtn = $('homeMenuBtn');
  const homeMenuPanel = $('homeMenuPanel');
  const menuSettingsBtn = $('menuSettingsBtn');
  const menuTermsBtn = $('menuTermsBtn');
  const homeBackBtn = $('homeBackBtn');
  const editorSettingsBtn = $('settings');
  const guideDialog = $('guideDialog');
  const guideClose = $('guideClose');
  const guideOpenTerms = $('guideOpenTerms');
  const termsDialog = $('termsDialog');
  const termsClose = $('termsClose');
  const settingsDialog = $('settingsDialog');
  const settingsClose = $('settingsClose');
  const homeConfirmDialog = $('homeConfirmDialog');
  const homeConfirmYes = $('homeConfirmYes');
  const homeConfirmNo = $('homeConfirmNo');

  // =====================================
  // ローカル設定（端末ブラウザ内のみ・外部送信なし）
  // =====================================
  const SETTINGS_STORAGE_KEY = 'rakupoji_settings_v1';
  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (!raw) return { soundEnabled: true, largeDocText: false };
      const parsed = JSON.parse(raw);
      const largeDocText = Boolean(parsed?.largeDocText);
      if (typeof parsed?.soundEnabled === 'boolean') return { soundEnabled: parsed.soundEnabled, largeDocText };
      if (parsed?.soundType === 'silent' || parsed?.soundType === 'off') return { soundEnabled: false, largeDocText };
      return { soundEnabled: true, largeDocText };
    } catch (_) {
      return { soundEnabled: true, largeDocText: false };
    }
  }
  const appSettings = loadSettings();
  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(appSettings));
    } catch (_) {
      // プライベートブラウズ等で保存不可の場合も動作を継続
    }
  }
  function syncDocFontUI() {
    const large = Boolean(appSettings.largeDocText);
    const compact = window.innerWidth <= 950;
    const sizePx = large ? (compact ? '16.5px' : '17.5px') : (compact ? '12px' : '13.5px');
    [guideDialog, termsDialog].forEach((modal) => {
      if (!modal) return;
      const panel = modal.querySelector('.doc-modal-panel') || modal;
      const body = modal.querySelector('.guide-body');
      panel.classList.toggle('is-large-text', large);
      if (body) body.style.fontSize = sizePx;
    });
    document.querySelectorAll('[data-doc-font-toggle]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(large));
      btn.textContent = large ? '標準サイズに戻す' : '文字を大きく';
    });
  }
  function syncSettingsUI() {
    if (settingsDialog) {
      const expected = appSettings.soundEnabled ? 'on' : 'off';
      settingsDialog.querySelectorAll('input[name="soundEnabled"]').forEach((input) => {
        input.checked = input.value === expected;
      });
    }
    syncDocFontUI();
  }

  function isHomeActive() {
    return document.body.classList.contains('is-home');
  }

  // 効果音（リップ音「パッ」／クッション音「ボン」）をWeb Audio APIで合成（外部ファイル不要）
  let popAudioCtx = null;
  let introPopTimer = null;
  function getPopAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!popAudioCtx) popAudioCtx = new AudioCtx();
    return popAudioCtx;
  }

  function scheduleLipPop(ctx, now) {
    // 1. リップ音の本体（素早くピッチが上がる柔らかいサイン波「ポッ」）
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(250, now);
    osc.frequency.exponentialRampToValueAtTime(760, now + 0.052);
    osc.frequency.exponentialRampToValueAtTime(600, now + 0.095);

    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(0.24, now + 0.005);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.105);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.115);

    // 2. 唇が離れる一瞬の空気音（「パッ」の軽いアタック）
    const noiseLen = Math.max(1, Math.floor(ctx.sampleRate * 0.022));
    const noiseBuf = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < noiseLen; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / noiseLen);
    }
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1750, now);
    filter.Q.setValueAtTime(1.8, now);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.09, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.02);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.024);
  }

  const DOG_SOUND_URL = './assets/sounds/dog.mp3';
  let dogAudioBuffer = null;
  let dogBufferLoading = null;
  let dogAudioFallback = null;

  function loadDogAudioBuffer(ctx) {
    if (dogAudioBuffer) return Promise.resolve(dogAudioBuffer);
    if (dogBufferLoading) return dogBufferLoading;
    dogBufferLoading = fetch(DOG_SOUND_URL)
      .then((res) => {
        if (!res.ok) throw new Error('Dog audio fetch failed');
        return res.arrayBuffer();
      })
      .then((buf) => ctx.decodeAudioData(buf))
      .then((decoded) => {
        dogAudioBuffer = decoded;
        return decoded;
      })
      .catch(() => null)
      .finally(() => { dogBufferLoading = null; });
    return dogBufferLoading;
  }

  function playDogAudioFallback() {
    try {
      if (!dogAudioFallback) {
        dogAudioFallback = new Audio(DOG_SOUND_URL);
        dogAudioFallback.preload = 'auto';
        dogAudioFallback.volume = 0.78;
      }
      dogAudioFallback.currentTime = 0;
      dogAudioFallback.play().catch(() => {});
    } catch (_) {
      // 再生不可環境では静かに無視
    }
  }

  function scheduleDeepDogBark(ctx, now) {
    if (dogAudioBuffer) {
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = dogAudioBuffer;
      gain.gain.setValueAtTime(0.78, now);
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(now);
      return;
    }
    loadDogAudioBuffer(ctx).then((decoded) => {
      if (decoded && ctx.state === 'running') {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = decoded;
        gain.gain.setValueAtTime(0.78, ctx.currentTime);
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(ctx.currentTime);
      } else {
        playDogAudioFallback();
      }
    });
  }

  function playEffectSound({ allowResume = true } = {}) {
    if (!appSettings.soundEnabled) return;
    try {
      const ctx = getPopAudioContext();
      if (!ctx) return;

      const schedule = () => {
        if (ctx.state !== 'running') return;
        // 5.8KB の音声をあらかじめデコードしておき、1% 当選時も遅延ゼロで鳴らす
        if (!dogAudioBuffer && !dogBufferLoading) loadDogAudioBuffer(ctx);
        const now = ctx.currentTime + 0.004;
        if (Math.random() < 0.01) scheduleDeepDogBark(ctx, now);
        else scheduleLipPop(ctx, now);
      };

      if (ctx.state === 'suspended') {
        if (!allowResume) return;
        ctx.resume().then(schedule).catch(() => {});
        return;
      }
      schedule();
    } catch (_) {
      // 音声再生不可環境では静かに無視
    }
  }

  function clearIntroPopTimer() {
    if (introPopTimer) {
      clearTimeout(introPopTimer);
      introPopTimer = null;
    }
  }

  function triggerCushionPop() {
    if (homeCushionLayer) {
      homeCushionLayer.classList.remove('is-popping');
      void homeCushionLayer.offsetWidth;
      homeCushionLayer.classList.add('is-popping');
    }
    playEffectSound({ allowResume: true });
  }

  function playHomeIntro({ withSound = false } = {}) {
    if (!homeScreen) return;
    clearIntroPopTimer();
    if (homeCushionLayer) homeCushionLayer.classList.remove('is-popping');
    homeScreen.classList.remove('is-animating');
    // リフローを挟んでリトリガー可能にする（prefers-reduced-motion時はCSS側で無効化）
    void homeScreen.offsetWidth;
    homeScreen.classList.add('is-animating');
    if (withSound && appSettings.soundEnabled) {
      // クッション演出（260ms開始）に合わせて効果音を再生
      introPopTimer = setTimeout(() => {
        introPopTimer = null;
        if (isHomeActive()) playEffectSound({ allowResume: false });
      }, 280);
    }
  }

  function closeHomeMenu() {
    if (!homeMenuPanel || !homeMenuBtn) return;
    homeMenuPanel.hidden = true;
    homeMenuBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleHomeMenu() {
    if (!homeMenuPanel || !homeMenuBtn) return;
    const willOpen = homeMenuPanel.hidden;
    homeMenuPanel.hidden = !willOpen;
    homeMenuBtn.setAttribute('aria-expanded', String(willOpen));
  }

  function enterEditor() {
    if (!isHomeActive()) return;
    closeHomeMenu();
    clearIntroPopTimer();
    document.body.classList.remove('is-home');
    if (homeScreen) homeScreen.hidden = true;
    layoutTemplatePanel();
    requestAnimationFrame(layoutTemplatePanel);
  }

  function showHomeScreen({ replayAnimation = true } = {}) {
    select(null);
    closeHomeMenu();
    // ユーザー操作起点なので AudioContext を解放しておく
    if (appSettings.soundEnabled) {
      try {
        const ctx = getPopAudioContext();
        if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      } catch (_) { /* ignore */ }
    }
    document.body.classList.add('is-home');
    if (homeScreen) {
      homeScreen.hidden = false;
      if (replayAnimation) playHomeIntro({ withSound: true });
    }
  }

  function initLogoFallbacks() {
    if (homeLogoStage) {
      const switchToText = () => {
        homeLogoStage.dataset.logoMode = 'text';
        if (homeLogoFallbackImg) homeLogoFallbackImg.hidden = true;
        if (homeLogoFallbackText) homeLogoFallbackText.hidden = false;
      };
      const switchToSingle = () => {
        if (homeLogoStage.dataset.logoMode !== 'layered') return;
        homeLogoStage.dataset.logoMode = 'single';
        if (!homeLogoFallbackImg) { switchToText(); return; }
        homeLogoFallbackImg.hidden = false;
        if (homeLogoFallbackImg.complete && homeLogoFallbackImg.naturalWidth === 0) {
          homeLogoFallbackImg.dispatchEvent(new Event('error'));
        }
      };

      if (homeLogoFallbackImg) {
        let triedLegacy = false;
        homeLogoFallbackImg.addEventListener('error', () => {
          if (!triedLegacy) {
            triedLegacy = true;
            homeLogoFallbackImg.src = './assets/images/logo.png';
          } else {
            switchToText();
          }
        });
      }

      homeLogoStage.querySelectorAll('.home-logo-layer').forEach((img) => {
        img.addEventListener('error', switchToSingle, { once: true });
        if (img.complete && img.naturalWidth === 0) switchToSingle();
      });
    }

    if (homeBackBtn) {
      const topbarLogo = homeBackBtn.querySelector('.logo-img');
      if (topbarLogo) {
        let triedLegacy = false;
        const onTopbarLogoError = () => {
          if (!triedLegacy) {
            triedLegacy = true;
            topbarLogo.src = './assets/images/logo.png';
          } else {
            topbarLogo.remove();
            const span = document.createElement('span');
            span.className = 'logo-text-fallback';
            span.innerHTML = 'らく<span>ポジ</span>';
            homeBackBtn.append(span);
          }
        };
        topbarLogo.addEventListener('error', onTopbarLogoError);
        if (topbarLogo.complete && topbarLogo.naturalWidth === 0) onTopbarLogoError();
      }
    }

    const guideCompareLogo = $('guideCompareLogo');
    if (guideCompareLogo) {
      let triedLegacy = false;
      const onGuideLogoError = () => {
        if (!triedLegacy) {
          triedLegacy = true;
          guideCompareLogo.src = './assets/images/logo.png';
        } else {
          const parent = guideCompareLogo.parentElement;
          guideCompareLogo.remove();
          if (parent) parent.textContent = 'らくポジ';
        }
      };
      guideCompareLogo.addEventListener('error', onGuideLogoError);
      if (guideCompareLogo.complete && guideCompareLogo.naturalWidth === 0) onGuideLogoError();
    }
  }

  function openDocModal(modal) {
    if (!modal) return;
    syncDocFontUI();
    modal.hidden = false;
    const panel = modal.querySelector('.doc-modal-panel');
    if (panel) panel.scrollTop = 0;
  }

  function closeDocModal(modal) {
    if (!modal) return;
    modal.hidden = true;
  }

  function openGuideDialog() {
    closeHomeMenu();
    openDocModal(guideDialog);
  }

  function openTermsDialog() {
    closeHomeMenu();
    closeDocModal(guideDialog);
    openDocModal(termsDialog);
  }

  function openSettingsDialog() {
    closeHomeMenu();
    syncSettingsUI();
    if (settingsDialog && !settingsDialog.open) settingsDialog.showModal();
  }

  function bindBackdropClose(dialog) {
    if (!dialog) return;
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      const inside = event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
      if (!inside) dialog.close();
    });
  }

  if (homeCushionHit) homeCushionHit.addEventListener('click', triggerCushionPop);
  if (homeStartBtn) homeStartBtn.addEventListener('click', () => enterEditor());
  if (homeCameraBtn) {
    homeCameraBtn.addEventListener('click', () => {
      closeHomeMenu();
      pendingHomeCamera = true;
      $('cameraInput').click();
    });
  }
  if (homeGuideBtn) homeGuideBtn.addEventListener('click', openGuideDialog);
  if (homeMenuBtn) {
    homeMenuBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleHomeMenu();
    });
  }
  if (menuSettingsBtn) menuSettingsBtn.addEventListener('click', openSettingsDialog);
  if (menuTermsBtn) menuTermsBtn.addEventListener('click', openTermsDialog);
  if (editorSettingsBtn) editorSettingsBtn.addEventListener('click', openSettingsDialog);
  if (guideOpenTerms) guideOpenTerms.addEventListener('click', openTermsDialog);
  if (homeBackBtn) {
    homeBackBtn.addEventListener('click', () => {
      if (homeConfirmDialog) {
        if (!homeConfirmDialog.open) homeConfirmDialog.showModal();
      } else {
        showHomeScreen({ replayAnimation: true });
      }
    });
  }
  if (homeConfirmYes && homeConfirmDialog) {
    homeConfirmYes.addEventListener('click', () => {
      homeConfirmDialog.close();
      showHomeScreen({ replayAnimation: true });
    });
  }
  if (homeConfirmNo && homeConfirmDialog) {
    homeConfirmNo.addEventListener('click', () => homeConfirmDialog.close());
  }
  if (guideClose && guideDialog) guideClose.addEventListener('click', () => closeDocModal(guideDialog));
  if (termsClose && termsDialog) termsClose.addEventListener('click', () => closeDocModal(termsDialog));
  if (settingsClose && settingsDialog) settingsClose.addEventListener('click', () => settingsDialog.close());
  [guideDialog, termsDialog].forEach((modal) => {
    if (!modal) return;
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeDocModal(modal);
    });
  });
  bindBackdropClose(settingsDialog);
  bindBackdropClose(homeConfirmDialog);

  if (settingsDialog) {
    settingsDialog.querySelectorAll('input[name="soundEnabled"]').forEach((input) => {
      input.addEventListener('change', () => {
        if (!input.checked) return;
        appSettings.soundEnabled = input.value === 'on';
        saveSettings();
        if (appSettings.soundEnabled) playEffectSound({ allowResume: true });
      });
    });
  }

  document.addEventListener('click', (event) => {
    if (homeMenuPanel && !homeMenuPanel.hidden && !event.target.closest('.home-menu-wrap')) {
      closeHomeMenu();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (termsDialog && !termsDialog.hidden) { closeDocModal(termsDialog); return; }
    if (guideDialog && !guideDialog.hidden) { closeDocModal(guideDialog); return; }
    if (homeMenuPanel && !homeMenuPanel.hidden) {
      closeHomeMenu();
      if (homeMenuBtn) homeMenuBtn.focus();
    }
  });

  window.addEventListener('resize', () => requestAnimationFrame(syncDocFontUI));
  window.addEventListener('orientationchange', () => setTimeout(syncDocFontUI, 120));

  document.querySelectorAll('[data-doc-font-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appSettings.largeDocText = !appSettings.largeDocText;
      saveSettings();
      syncDocFontUI();
    });
  });

  syncSettingsUI();

  initLogoFallbacks();
  if (isHomeActive()) playHomeIntro();

  $('cameraInput').addEventListener('cancel', () => { pendingHomeCamera = false; });
  $('camera').addEventListener('click', () => {
    pendingHomeCamera = false;
    $('cameraInput').click();
  });

  [$('upload'), $('cameraInput')].forEach((input) => input.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    // Allow selecting the same file again.
    event.target.value = '';
    const fromHome = pendingHomeCamera || isHomeActive();
    pendingHomeCamera = false;
    if (!file || (!file.type.startsWith('image/') && !/\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(file.name))) return;

    if (fromHome && homeCameraBtn) homeCameraBtn.disabled = true;
    loadAndResizePhotoAsset(file)
      .then((asset) => {
        if (fromHome) enterEditor();
        const { w: paperW, h: paperH } = dimensions();
        const maxWidth = paperW * 0.45;
        const maxHeight = paperH * 0.75;
        const ratio = Math.min(maxWidth / asset.width, maxHeight / asset.height);
        const baseWidth = asset.width * ratio;
        const baseHeight = asset.height * ratio;
        const offset = (photoStates.size % 5) * 18;
        const cx = clamp(paperW / 2 + offset, baseWidth / 2, Math.max(baseWidth / 2, paperW - baseWidth / 2));
        const cy = clamp(paperH / 2 + offset, baseHeight / 2, Math.max(baseHeight / 2, paperH - baseHeight / 2));

        const node = document.createElement('img');
        node.className = 'photo';
        node.alt = '配置写真';
        node.draggable = false;
        photos.append(node);
        photoStates.set(node, {
          id: 'photo-' + (++idSerial),
          assetId: asset.id,
          cx,
          cy,
          baseWidth,
          baseHeight,
          scale: 1,
          rotation: 0,
          crop: { x: 0, y: 0, w: 1, h: 1 },
          cropUrl: null,
          renderToken: 0
        });
        displayPhoto(node, { selectAfter: true });
        recordHistory();
      })
      .catch(() => {
        alert('写真を読み込めませんでした');
      })
      .finally(() => {
        if (homeCameraBtn) homeCameraBtn.disabled = false;
      });
  }));

  // =====================================
  // トリミングダイアログ
  // =====================================
  const cropDialog = $('cropDialog'), cropStage = $('cropStage'), cropImage = $('cropImage'), cropBox = $('cropBox');
  let editCrop, imageRect, cropDrag = null;
  const positions = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const handles = {};
  positions.forEach((pos) => {
    const handle = document.createElement('div');
    handle.className = 'crop-handle'; handle.dataset.pos = pos;
    cropBox.append(handle); handles[pos] = handle;
  });

  function showCrop() {
    const { x, y, w, h } = editCrop;
    cropBox.style.left = (imageRect.x + x * imageRect.w) + 'px';
    cropBox.style.top = (imageRect.y + y * imageRect.h) + 'px';
    cropBox.style.width = w * imageRect.w + 'px';
    cropBox.style.height = h * imageRect.h + 'px';
    const xy = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
    positions.forEach((pos) => {
      handles[pos].style.left = xy[pos][0] * 100 + '%';
      handles[pos].style.top = xy[pos][1] * 100 + '%';
    });
  }

  function fitCropImage() {
    const state = photoStates.get(cropTarget);
    const asset = state ? photoAssets.get(state.assetId) : null;
    if (!asset) return;
    const maxW = cropStage.clientWidth, maxH = cropStage.clientHeight;
    const ratio = Math.min(maxW / asset.width, maxH / asset.height);
    imageRect = { w: asset.width * ratio, h: asset.height * ratio };
    imageRect.x = (maxW - imageRect.w) / 2;
    imageRect.y = (maxH - imageRect.h) / 2;
    Object.assign(cropImage.style, {
      left: imageRect.x + 'px',
      top: imageRect.y + 'px',
      width: imageRect.w + 'px',
      height: imageRect.h + 'px'
    });
    showCrop();
  }

  function closeCropDialog() {
    cropDialog.close();
    cropImage.removeAttribute('src');
    cropTarget = null;
  }

  $('cropButton').onclick = () => {
    if (!photoStates.has(selected)) { alert('写真を選択してください'); return; }
    cropTarget = selected;
    const state = photoStates.get(cropTarget);
    const asset = photoAssets.get(state.assetId);
    if (!asset) return;
    editCrop = { ...state.crop };
    cropImage.src = asset.url;
    cropDialog.showModal();
    fitCropImage();
  };

  cropBox.addEventListener('pointerdown', (event) => {
    const pos = event.target.dataset.pos;
    if (!pos) return;
    cropDrag = { id: event.pointerId, pos, startX: event.clientX, startY: event.clientY, initial: { ...editCrop } };
    event.target.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  cropBox.addEventListener('pointermove', (event) => {
    if (!cropDrag || event.pointerId !== cropDrag.id) return;
    const { pos, initial } = cropDrag;
    const dx = (event.clientX - cropDrag.startX) / imageRect.w;
    const dy = (event.clientY - cropDrag.startY) / imageRect.h;
    let left = initial.x, right = initial.x + initial.w, top = initial.y, bottom = initial.y + initial.h;
    if (pos.includes('w')) left = clamp(initial.x + dx, 0, right - 0.03);
    if (pos.includes('e')) right = clamp(initial.x + initial.w + dx, left + 0.03, 1);
    if (pos.includes('n')) top = clamp(initial.y + dy, 0, bottom - 0.03);
    if (pos.includes('s')) bottom = clamp(initial.y + initial.h + dy, top + 0.03, 1);
    editCrop = { x: left, y: top, w: right - left, h: bottom - top };
    showCrop();
  });
  ['pointerup', 'pointercancel'].forEach((name) => cropBox.addEventListener(name, () => { cropDrag = null; }));
  $('cropReset').onclick = () => { editCrop = { x: 0, y: 0, w: 1, h: 1 }; showCrop(); };
  $('cropCancel').onclick = closeCropDialog;
  $('cropApply').onclick = () => {
    if (cropTarget && photoStates.has(cropTarget)) {
      photoStates.get(cropTarget).crop = { ...editCrop };
      displayPhoto(cropTarget, { selectAfter: true });
    }
    closeCropDialog();
    recordHistory();
  };

  recordHistory();

  // =====================================
  // 印刷・PDF共通: 論理キャンバスを1枚のCanvasに安全描画
  // 端末負荷（iPhone/iPad/PC・メモリ上限）に応じて解像度係数を自動調整
  // =====================================
  function getSafeRenderFactor(requestedFactor) {
    const w = paper.clientWidth || PAPER_WIDTH;
    const h = paper.clientHeight || PAPER_HEIGHT;
    const lowMem = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
    const deviceDefault = isIPhone ? 2 : (isIOS || lowMem ? 2.2 : 3);
    const maxPixels = isIPhone ? 2600000 : (isIOS || lowMem ? 3600000 : 6000000);
    const maxFactorByPixels = Math.sqrt(maxPixels / (w * h));
    const desired = typeof requestedFactor === 'number' ? Math.min(requestedFactor, deviceDefault) : deviceDefault;
    return Math.max(1, Math.min(desired, maxFactorByPixels));
  }

  function drawMosaicOnCanvas(ctx, paperCanvas, node, factor) {
    const state = mosaicStates.get(node);
    if (!state) return;
    const { cx, cy, width: w, height: h, scale: sc, rotation, shape } = state;
    const sw = w * sc;
    const sh = h * sc;
    const rad = (rotation * Math.PI) / 180;
    const halfW = (Math.abs(sw * Math.cos(rad)) + Math.abs(sh * Math.sin(rad))) / 2;
    const halfH = (Math.abs(sw * Math.sin(rad)) + Math.abs(sh * Math.cos(rad))) / 2;
    const pad = 12 * sc;

    const bx0 = Math.max(0, Math.floor((cx - halfW - pad) * factor));
    const by0 = Math.max(0, Math.floor((cy - halfH - pad) * factor));
    const bx1 = Math.min(paperCanvas.width, Math.ceil((cx + halfW + pad) * factor));
    const by1 = Math.min(paperCanvas.height, Math.ceil((cy + halfH + pad) * factor));
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    if (bw <= 0 || bh <= 0) return;

    // 多段ダウンサンプリング＋バイリニア拡大で、iOS Safari含む全環境で滑らかなぼかしを軽量生成
    const blurDiv = Math.max(10, 14 * sc) * factor;
    const w1 = Math.max(8, Math.round(bw / Math.max(2, blurDiv / 3)));
    const h1 = Math.max(8, Math.round(bh / Math.max(2, blurDiv / 3)));
    const w2 = Math.max(4, Math.round(bw / blurDiv));
    const h2 = Math.max(4, Math.round(bh / blurDiv));

    const t1 = document.createElement('canvas');
    const t2 = document.createElement('canvas');
    const patch = document.createElement('canvas');
    try {
      t1.width = w1; t1.height = h1;
      const c1 = t1.getContext('2d');
      c1.imageSmoothingEnabled = true;
      c1.imageSmoothingQuality = 'high';
      c1.drawImage(paperCanvas, bx0, by0, bw, bh, 0, 0, w1, h1);

      t2.width = w2; t2.height = h2;
      const c2 = t2.getContext('2d');
      c2.imageSmoothingEnabled = true;
      c2.imageSmoothingQuality = 'high';
      c2.drawImage(t1, 0, 0, w1, h1, 0, 0, w2, h2);

      c1.clearRect(0, 0, w1, h1);
      c1.drawImage(t2, 0, 0, w2, h2, 0, 0, w1, h1);
      releaseCanvas(t2);

      patch.width = bw; patch.height = bh;
      const pctx = patch.getContext('2d');
      pctx.imageSmoothingEnabled = true;
      pctx.imageSmoothingQuality = 'high';
      pctx.drawImage(t1, 0, 0, w1, h1, 0, 0, bw, bh);
      releaseCanvas(t1);

      // 画面表示と同じごく淡いすりガラス感を加える
      pctx.fillStyle = 'rgba(222, 230, 238, 0.22)';
      pctx.fillRect(0, 0, bw, bh);

      // 形状でマスク（丸型は周囲を柔らかくフェード）
      pctx.globalCompositeOperation = 'destination-in';
      pctx.save();
      pctx.translate(cx * factor - bx0, cy * factor - by0);
      pctx.rotate(rad);
      pctx.scale(sc * factor, sc * factor);
      if (shape === 'circle') {
        const r = Math.min(w, h) / 2;
        const grad = pctx.createRadialGradient(0, 0, 0, 0, 0, r);
        grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
        grad.addColorStop(0.72, 'rgba(0, 0, 0, 1)');
        grad.addColorStop(0.88, 'rgba(0, 0, 0, 0.55)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        pctx.fillStyle = grad;
        pctx.fillRect(-w / 2, -h / 2, w, h);
      } else {
        pctx.beginPath();
        drawRoundedRectPath(pctx, -w / 2, -h / 2, w, h, 14);
        pctx.fillStyle = '#000';
        pctx.fill();
      }
      pctx.restore();

      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(patch, bx0, by0);
      ctx.restore();
    } finally {
      releaseCanvas(t1);
      releaseCanvas(t2);
      releaseCanvas(patch);
    }
  }

  function renderPaperCanvas({ factor } = {}) {
    const w = paper.clientWidth || PAPER_WIDTH;
    const h = paper.clientHeight || PAPER_HEIGHT;
    const primary = getSafeRenderFactor(factor);
    const candidates = [primary, Math.min(primary, 1.5), 1].filter((v, i, arr) => arr.indexOf(v) === i);

    let lastError = null;
    for (const f of candidates) {
      const canvas = document.createElement('canvas');
      try {
        canvas.width = Math.max(1, Math.round(w * f));
        canvas.height = Math.max(1, Math.round(h * f));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');

        ctx.scale(f, f);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);

        // 1. 写真（最背面・回転＋トリミング反映）
        for (const image of photos.querySelectorAll('img.photo')) {
          const state = photoStates.get(image);
          if (!state) continue;
          const asset = photoAssets.get(state.assetId);
          const { w: visW, h: visH } = photoVisualSize(state);
          const drawW = visW * state.scale;
          const drawH = visH * state.scale;

          ctx.save();
          ctx.translate(state.cx, state.cy);
          ctx.rotate((state.rotation * Math.PI) / 180);
          if (asset && asset.img.complete && asset.img.naturalWidth) {
            const srcW = asset.img.naturalWidth;
            const srcH = asset.img.naturalHeight;
            ctx.drawImage(
              asset.img,
              srcW * state.crop.x, srcH * state.crop.y,
              srcW * state.crop.w, srcH * state.crop.h,
              -drawW / 2, -drawH / 2, drawW, drawH
            );
          } else if (image.complete && image.naturalWidth) {
            ctx.drawImage(image, -drawW / 2, -drawH / 2, drawW, drawH);
          }
          ctx.restore();
        }

        // 2. モザイク（写真の上、ラベル・矢印の下）
        for (const mosaic of mosaics.querySelectorAll('.mosaic')) {
          drawMosaicOnCanvas(ctx, canvas, mosaic, f);
        }

        // 3. ラベル・文章・矢印（最前面）
        for (const item of items.children) {
          if (item.classList.contains('arrow') && item.points) {
            const { x1, y1, x2, y2 } = item.points;
            const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
            const ux = dx / len, uy = dy / len;
            const wing = 15, back = 20;
            const drawStroke = (color, width) => {
              ctx.beginPath();
              ctx.moveTo(x1, y1);
              ctx.lineTo(x2, y2);
              ctx.lineTo(x2 - back * ux - wing * uy, y2 - back * uy + wing * ux);
              ctx.moveTo(x2, y2);
              ctx.lineTo(x2 - back * ux + wing * uy, y2 - back * uy - wing * ux);
              ctx.strokeStyle = color;
              ctx.lineWidth = width;
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              ctx.stroke();
            };
            drawStroke('#fff', 11);
            drawStroke('#111', 5);
          } else if (item.classList.contains('item')) {
            const x = parseFloat(item.style.left) || 0;
            const y = parseFloat(item.style.top) || 0;
            const sc = scaleOf(item);
            const cs = getComputedStyle(item);
            const iw = item.offsetWidth;
            const ih = item.offsetHeight;
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(sc, sc);
            const radius = parseFloat(cs.borderRadius) || 5;
            ctx.beginPath();
            drawRoundedRectPath(ctx, 0, 0, iw, ih, radius);
            ctx.fillStyle = cs.backgroundColor;
            ctx.fill();
            ctx.strokeStyle = cs.borderColor;
            ctx.lineWidth = parseFloat(cs.borderTopWidth) || 1;
            ctx.stroke();
            const padX = parseFloat(cs.paddingLeft) || 9;
            const padY = parseFloat(cs.paddingTop) || 6;
            const fontSize = parseFloat(cs.fontSize) || 19;
            ctx.fillStyle = cs.color;
            ctx.font = `${cs.fontWeight} ${fontSize}px ${cs.fontFamily}`;
            ctx.textBaseline = 'top';
            const lines = item.textContent.split('\n');
            lines.forEach((line, i) => ctx.fillText(line, padX, padY + i * fontSize * 1.3, iw - padX * 2));
            ctx.restore();
          }
        }
        return canvas;
      } catch (err) {
        releaseCanvas(canvas);
        lastError = err;
      }
    }
    throw lastError || new Error('Failed to render paper canvas');
  }

  let cleanupTimer = null;
  let printRasterUrl = null;
  function cleanupPrint() {
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      cleanupTimer = null;
    }
    document.body.classList.remove('raster-print');
    $('printSheet').replaceChildren();
    if (printRasterUrl) {
      URL.revokeObjectURL(printRasterUrl);
      printRasterUrl = null;
    }
  }
  window.addEventListener('afterprint', cleanupPrint);

  async function preparePrintSheetAsync() {
    const canvas = renderPaperCanvas();
    let blob;
    try {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.94);
    } finally {
      releaseCanvas(canvas);
    }
    const url = URL.createObjectURL(blob);
    printRasterUrl = url;
    const image = document.createElement('img');
    image.className = 'print-raster';
    image.alt = 'ポジショニング用紙';
    image.src = url;
    try {
      if (typeof image.decode === 'function') await image.decode();
    } catch (_) {
      // decode() が失敗しても onload 相当で描画を継続
    }
    $('printSheet').replaceChildren(image);
    document.body.classList.add('raster-print');
  }

  // ブラウザメニュー等からの直接印刷用同期フォールバック
  function preparePrintSheetSync() {
    const canvas = renderPaperCanvas({ factor: isIPhone ? 1.5 : 2 });
    let dataUrl;
    try {
      dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    } finally {
      releaseCanvas(canvas);
    }
    const image = document.createElement('img');
    image.className = 'print-raster';
    image.alt = 'ポジショニング用紙';
    image.src = dataUrl;
    $('printSheet').replaceChildren(image);
    document.body.classList.add('raster-print');
  }

  window.addEventListener('beforeprint', () => {
    if (!$('printSheet').firstElementChild) {
      try { preparePrintSheetSync(); } catch (_) { /* ignore */ }
    }
  });

  const printBtn = $('print');
  printBtn.onclick = async () => {
    printBtn.disabled = true;
    try {
      select(null);
      cleanupPrint();
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      await preparePrintSheetAsync();
      requestAnimationFrame(() => {
        window.print();
        cleanupTimer = setTimeout(cleanupPrint, 3000);
      });
    } catch (_) {
      cleanupPrint();
      alert('印刷の準備に失敗しました');
    } finally {
      printBtn.disabled = false;
    }
  };

  // =====================================
  // PDFサロゲート（ゼロ依存）
  // renderPaperCanvas() の出力画像をそのままA4横向き1ページのPDFバイナリに包む
  // =====================================
  function buildSinglePagePdfFromJpeg(jpegBytes, imgWidth, imgHeight) {
    // A4 landscape in PDF points (1 pt = 1/72 inch): 297mm x 210mm
    const pageW = 841.89;
    const pageH = 595.28;
    const margin = 16; // 約5.6mmのセーフマージン
    const drawWMax = pageW - margin * 2;
    const drawHMax = pageH - margin * 2;
    const scale = Math.min(drawWMax / imgWidth, drawHMax / imgHeight);
    const drawW = imgWidth * scale;
    const drawH = imgHeight * scale;
    const x = (pageW - drawW) / 2;
    const y = (pageH - drawH) / 2;

    const enc = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let length = 0;

    const pushBytes = (bytes) => {
      parts.push(bytes);
      length += bytes.length;
    };
    const pushStr = (str) => pushBytes(enc.encode(str));
    const startObj = (id) => {
      offsets[id] = length;
      pushStr(`${id} 0 obj\n`);
    };
    const endObj = () => pushStr('endobj\n');

    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

    // 1: Catalog
    startObj(1);
    pushStr('<< /Type /Catalog /Pages 2 0 R >>\n');
    endObj();

    // 2: Pages
    startObj(2);
    pushStr('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\n');
    endObj();

    // 3: Page (A4 landscape)
    startObj(3);
    pushStr(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\n`);
    endObj();

    // 4: Image XObject (DCTDecode = JPEG)
    startObj(4);
    pushStr(`<< /Type /XObject /Subtype /Image /Width ${imgWidth} /Height ${imgHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
    pushBytes(jpegBytes);
    pushStr('\nendstream\n');
    endObj();

    // 5: Content stream
    const content = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm\n/Im0 Do\nQ\n`;
    const contentBytes = enc.encode(content);
    startObj(5);
    pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('endstream\n');
    endObj();

    // xref
    const xrefPos = length;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i < offsets.length; i++) {
      pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

    return new Blob(parts, { type: 'application/pdf' });
  }

  function dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function makePdfFilename() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `rakupoji_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.pdf`;
  }

  async function exportPaperPdf() {
    select(null);
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
    const canvas = renderPaperCanvas();
    const imgW = canvas.width;
    const imgH = canvas.height;
    let jpegBlob;
    try {
      jpegBlob = await canvasToBlob(canvas, 'image/jpeg', 0.92);
    } finally {
      releaseCanvas(canvas);
    }
    const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
    const pdfBlob = buildSinglePagePdfFromJpeg(jpegBytes, imgW, imgH);
    const filename = makePdfFilename();

    // iPhone / iPad では共有シートからそのままAirPrint・ファイル保存が可能
    if (typeof File === 'function' && navigator.canShare) {
      const pdfFile = new File([pdfBlob], filename, { type: 'application/pdf' });
      if (navigator.canShare({ files: [pdfFile] })) {
        try {
          await navigator.share({ files: [pdfFile], title: filename });
          return;
        } catch (err) {
          // ユーザーによるキャンセル時はダウンロードへ落とさない
          if (err && err.name === 'AbortError') return;
        }
      }
    }

    // PC / 非対応ブラウザ向けダウンロード
    const url = URL.createObjectURL(pdfBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  const exportPdfBtn = $('exportPdf');
  if (exportPdfBtn) {
    exportPdfBtn.addEventListener('click', () => {
      exportPdfBtn.disabled = true;
      exportPaperPdf()
        .catch(() => alert('PDFの作成に失敗しました'))
        .finally(() => { exportPdfBtn.disabled = false; });
    });
  }

  // ページ離脱時に残存 Object URL を一括解放
  window.addEventListener('pagehide', () => {
    cleanupPrint();
    for (const state of photoStates.values()) revokePhotoNodeCropUrl(state);
    for (const asset of photoAssets.values()) URL.revokeObjectURL(asset.url);
    photoAssets.clear();
  });
})();
