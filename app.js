(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const paper = $('paper'), photos = $('photoLayer'), items = $('itemsLayer');
  const NS = 'http://www.w3.org/2000/svg';
  let selected = null;
  const photoStates = new Map();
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
  // iPhone landscape & iPad (incl. 8th gen 1080x810 / 810x1080) template panel toggle.
  // Keep the paper's original logical coordinates (900 x 636.36).
  const templateToggle = $('templateToggle');
  const editor = paper.closest('.editor');
  const paperFrame = $('paperFrame');
  const PAPER_WIDTH = 900;
  const PAPER_HEIGHT = PAPER_WIDTH / (297 / 210);
  function layoutTemplatePanel() {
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
  }
  templateToggle.addEventListener('click', () => {
    document.querySelector('main').classList.toggle('templates-closed');
    requestAnimationFrame(layoutTemplatePanel);
  });
  window.addEventListener('resize', () => requestAnimationFrame(layoutTemplatePanel));
  window.addEventListener('orientationchange', () => setTimeout(() => requestAnimationFrame(layoutTemplatePanel), 100));
  requestAnimationFrame(layoutTemplatePanel);
  function paperViewScale() { const r = paper.getBoundingClientRect(); return r.width / (paper.clientWidth || 1); }

  // Undo history contains editor DOM and photo metadata. It is kept only in memory.
  const history = [];
  let historyIndex = -1;
  let restoring = false;
  function snapshot() {
    const photoData = [...photos.children].map((node) => {
      const state = photoStates.get(node);
      return { markup: node.outerHTML, state: state ? { ...state, crop: { ...state.crop } } : null };
    });
    const itemData = [...items.children].map((node) => ({
      markup: node.outerHTML, points: node.points ? { ...node.points } : null
    }));
    return { photoData, itemData };
  }
  function snapshotKey(state) {
    return JSON.stringify({ photos: state.photoData.map((p) => [p.markup, p.state?.crop]), items: state.itemData });
  }
  function updateHistoryButtons() {
    $('undo').disabled = historyIndex <= 0;
    $('redo').disabled = historyIndex >= history.length - 1;
  }
  function recordHistory() {
    if (restoring) return;
    const next = snapshot();
    if (historyIndex >= 0 && snapshotKey(history[historyIndex]) === snapshotKey(next)) return;
    history.splice(historyIndex + 1);
    history.push(next);
    if (history.length > 40) history.shift();
    historyIndex = history.length - 1;
    updateHistoryButtons();
  }
  function restoreHistory(state) {
    restoring = true;
    select(null);
    photos.replaceChildren();
    items.replaceChildren();
    photoStates.clear();
    for (const entry of state.photoData) {
      const box = document.createElement('div'); box.innerHTML = entry.markup;
      const node = box.firstElementChild;
      photos.append(node);
      if (entry.state) photoStates.set(node, { ...entry.state, crop: { ...entry.state.crop } });
    }
    for (const entry of state.itemData) {
      let node;
      if (entry.points) {
        const box = document.createElement('div');
        box.innerHTML = entry.markup;
        node = box.firstElementChild;
        node.points = { ...entry.points };
        drawArrow(node);
      } else {
        const box = document.createElement('div'); box.innerHTML = entry.markup;
        node = box.firstElementChild;
      }
      items.append(node);
    }
    items.querySelectorAll('.attached-arrow').forEach(drawAttachedArrow);
    $('empty').hidden = photoStates.size > 0;
    restoring = false;
    updateHistoryButtons();
  }
  $('undo').onclick = () => { if (historyIndex > 0) restoreHistory(history[--historyIndex]); };
  $('redo').onclick = () => { if (historyIndex < history.length - 1) restoreHistory(history[++historyIndex]); };

  const svg = (tag, attrs = {}) => {
    const node = document.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
    return node;
  };
  function select(node) {
    document.querySelectorAll('.selected').forEach((el) => el.classList.remove('selected'));
    selected = node;
    if (node) { node.classList.add('selected'); if(node.classList.contains('attached-label')) { const arrow=getPair(node); if(arrow)arrow.classList.add('selected'); } }
  }
  function dimensions() { return { w: paper.clientWidth, h: paper.clientHeight }; }
  function scaleOf(node) { return Number(node.dataset.scale || 1); }
  function scaleNode(node, value) {
    const previous = scaleOf(node);
    const scale = clamp(value, .5, 3);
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
    const { w, h } = dimensions(), s = scaleOf(node);
    node.style.left = clamp(parseFloat(node.style.left) || 0, 0, Math.max(0, w - node.offsetWidth * s)) + 'px';
    node.style.top = clamp(parseFloat(node.style.top) || 0, 0, Math.max(0, h - node.offsetHeight * s)) + 'px';
  }
  function place(node, layer) {
    layer.append(node);
    node.dataset.scale = '1';
    node.style.left = Math.max(0, (paper.clientWidth - node.offsetWidth) / 2) + 'px';
    node.style.top = Math.max(0, (paper.clientHeight - node.offsetHeight) / 2) + 'px';
    select(node);
  }
  document.querySelectorAll('.options').forEach((group) => {
    let categoryIndex = -1;
    [...group.children].forEach((child) => {
      if (child.classList.contains('category')) categoryIndex++;
      else if (child.tagName === 'BUTTON') child.classList.add('category-color-' + categoryIndex);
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
  let pairSerial = 0;
  function getPair(node) {
    return [...items.children].find(el => el !== node && el.dataset.pair && el.dataset.pair === node.dataset.pair);
  }
  function roundedBorderPoint(label, tipX, tipY) {
    const scale = scaleOf(label), x = parseFloat(label.style.left) || 0, y = parseFloat(label.style.top) || 0;
    const w = label.offsetWidth * scale, h = label.offsetHeight * scale;
    const cx = x + w / 2, cy = y + h / 2;
    let dx = tipX - cx, dy = tipY - cy;
    if (Math.hypot(dx,dy) < 0.001) { dx = 1; dy = -1; }
    const len = Math.hypot(dx,dy); dx /= len; dy /= len;
    const r = Math.min(5 * scale, w / 2, h / 2);
    function inside(t) {
      const px = Math.abs(dx*t), py = Math.abs(dy*t);
      const qx = Math.max(px-(w/2-r),0), qy = Math.max(py-(h/2-r),0);
      return px <= w/2 && py <= h/2 && qx*qx+qy*qy <= r*r+1e-6;
    }
    let lo=0, hi=Math.hypot(w,h)+1;
    for(let i=0;i<35;i++){const mid=(lo+hi)/2;if(inside(mid))lo=mid;else hi=mid;}
    return {x:cx+dx*lo,y:cy+dy*lo};
  }
  function drawAttachedArrow(arrow) {
    const label = getPair(arrow);
    if (!label || !arrow.points) return;
    const start = roundedBorderPoint(label, arrow.points.x2, arrow.points.y2);
    arrow.points.x1=start.x; arrow.points.y1=start.y;
    drawArrow(arrow);
  }
  function updatePair(label) {
    const arrow=getPair(label);
    if (arrow && arrow.points) drawAttachedArrow(arrow);
  }
  function insertAttachedLabel(text) {
    const label=document.createElement('div');
    label.className='item attached-label'; label.textContent=text;
    label.dataset.pair='pair-'+(++pairSerial)+'-'+Date.now();
    place(label,items);
    const arrow=svg('svg',{class:'arrow attached-arrow',width:'100%',height:'100%'});
    arrow.style.left='0';arrow.style.top='0';arrow.style.width='100%';arrow.style.height='100%';
    arrow.dataset.pair=label.dataset.pair;
    const x=parseFloat(label.style.left)+label.offsetWidth/2;
    const y=parseFloat(label.style.top)+label.offsetHeight/2;
    const edge=roundedBorderPoint(label,x+1000,y-1000);
    arrow.points={x1:edge.x,y1:edge.y,x2:edge.x+80/Math.sqrt(2),y2:edge.y-80/Math.sqrt(2)};
    arrow.append(svg('path',{class:'outline',fill:'none',stroke:'white','stroke-width':11,'stroke-linecap':'round','stroke-linejoin':'round'}));
    arrow.append(svg('path',{class:'ink',fill:'none',stroke:'#111','stroke-width':5,'stroke-linecap':'round','stroke-linejoin':'round'}));
    arrow.append(svg('line',{class:'hit'}));
    for(const end of ['start','end']) arrow.append(svg('circle',{class:'handle',r:10,'data-end':end}));
    items.insertBefore(arrow,label);
    drawAttachedArrow(arrow);
    select(arrow);
  }
  document.querySelectorAll('[data-arrow]').forEach((button) => button.addEventListener('click', () => {
    const node = svg('svg', { class: 'arrow', width: '100%', height: '100%' });
    node.style.left = '0'; node.style.top = '0';
    node.style.width = '100%'; node.style.height = '100%';
    const { w, h } = dimensions(), cx = w / 2, cy = h / 2;
    const vectors = { right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1] };
    const [dx, dy] = vectors[button.dataset.arrow];
    node.points = { x1: cx - dx * 55, y1: cy - dy * 55, x2: cx + dx * 55, y2: cy + dy * 55 };
    node.append(svg('path', { class: 'outline', fill: 'none', stroke: 'white', 'stroke-width': 11, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    node.append(svg('path', { class: 'ink', fill: 'none', stroke: '#111', 'stroke-width': 5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    node.append(svg('line', { class: 'hit' }));
    for (const end of ['start', 'end']) node.append(svg('circle', { class: 'handle', r: 10, 'data-end': end }));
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
    const arrow = event.target.closest('.arrow');
    const node = arrow || event.target.closest('.item,.photo');
    if (!node) { select(null); return; }
    select(node);
    const point = pointerPosition(event);
    const handle = event.target.closest('.handle');
    if (arrow) {
      interaction = { node, id: event.pointerId, mode: arrow.classList.contains('attached-arrow') ? 'end' : (handle ? handle.dataset.end : 'arrow'), x: point.x, y: point.y, original: { ...node.points } };
    } else {
      const rect = node.getBoundingClientRect();
      interaction = { node, id: event.pointerId, mode: 'move', dx: (event.clientX - rect.left) / paperViewScale(), dy: (event.clientY - rect.top) / paperViewScale(), lastX:point.x,lastY:point.y };
    }
    fingers.set(event.pointerId, point);
    fingerTargets.set(event.pointerId, node);
    event.target.setPointerCapture(event.pointerId);
    if (fingers.size === 2) {
      const [a, b] = [...fingers.values()];
      const targets = [...fingerTargets.values()];
      const owner = (el) => el && el.classList.contains('attached-arrow') ? getPair(el) : el;
      const first = owner(targets[0]), second = owner(targets[1]);
      if (first && first === second && !first.points) {
        interaction = { node: first, mode: 'pinch', distance: Math.hypot(a.x - b.x, a.y - b.y), scale: scaleOf(first) };
        select(first);
      } else if (!arrow && first === second) {
        interaction = { node, mode: 'pinch', distance: Math.hypot(a.x - b.x, a.y - b.y), scale: scaleOf(node) };
      }
    }
    event.preventDefault();
  });
  paper.addEventListener('pointermove', (event) => {
    if (!fingers.has(event.pointerId) || !interaction) return;
    const point = pointerPosition(event);
    fingers.set(event.pointerId, point);
    const { node, mode } = interaction;
    if (mode !== 'pinch') {
      const r = paper.getBoundingClientRect();
      const outside = event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
      if (outside) {
        if (!dragGhost) {
          dragGhost = document.createElement('div');
          dragGhost.className = 'drag-ghost';
          dragGhost.textContent = photoStates.has(node) ? '写真' : node.points ? '矢印' : node.textContent.slice(0, 30);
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
      if (interaction.distance > 0) scaleNode(node, interaction.scale * Math.hypot(a.x - b.x, a.y - b.y) / interaction.distance);
    } else if (mode === 'move' && interaction.id === event.pointerId) {
      const r = paper.getBoundingClientRect(), s = scaleOf(node);
      node.style.left = clamp((event.clientX - r.left) / paperViewScale() - interaction.dx, 0, Math.max(0, paper.clientWidth - node.offsetWidth * s)) + 'px';
      node.style.top = clamp((event.clientY - r.top) / paperViewScale() - interaction.dy, 0, Math.max(0, paper.clientHeight - node.offsetHeight * s)) + 'px';
      if (node.dataset.pair) {
        const pair=getPair(node);
        if(pair && pair.points){pair.points.x2+=point.x-interaction.lastX;pair.points.y2+=point.y-interaction.lastY;drawAttachedArrow(pair);}
        interaction.lastX=point.x;interaction.lastY=point.y;
      }
    } else if (interaction.id === event.pointerId && node.points) {
      const dx = point.x - interaction.x, dy = point.y - interaction.y;
      if (mode === 'arrow') {
        node.points = { x1: interaction.original.x1 + dx, y1: interaction.original.y1 + dy, x2: interaction.original.x2 + dx, y2: interaction.original.y2 + dy };
      } else {
        node.points[mode === 'start' ? 'x1' : 'x2'] = clamp(point.x, 0, paper.clientWidth);
        node.points[mode === 'start' ? 'y1' : 'y2'] = clamp(point.y, 0, paper.clientHeight);
      }
      if(node.classList.contains('attached-arrow')) drawAttachedArrow(node); else drawArrow(node);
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
    if (interaction && interaction.node && interaction.mode !== 'pinch') {
      if (overTrash(event.clientX, event.clientY)) {
        select(interaction.node);
        $('remove').click();
      } else if (interaction.node.isConnected && !interaction.node.points) {
        boundNode(interaction.node);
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
  $('freeText').onclick = () => { const node = document.createElement('div'); node.className = 'item'; node.textContent = ''; place(node, items); openText(); textDialog.addEventListener('close', () => { if (!node.textContent.trim()) { node.remove(); select(null); recordHistory(); } }, { once: true }); };
  $('trashDrop').onclick = () => $('remove').click();
  items.addEventListener('dblclick', (event) => { if (event.target.closest('.item')) { select(event.target.closest('.item')); openText(); } });
  $('textCancel').onclick = () => textDialog.close();
  $('textApply').onclick = () => {
    if (selected && $('textInput').value.trim()) { selected.textContent = $('textInput').value; if(selected.dataset.pair)updatePair(selected); }
    textDialog.close();
    recordHistory();
  };
  $('minus').onclick = () => { if (selected && !selected.points) { scaleNode(selected, scaleOf(selected) / 1.15); recordHistory(); } };
  $('plus').onclick = () => { if (selected && !selected.points) { scaleNode(selected, scaleOf(selected) * 1.15); recordHistory(); } };
  function deletePhoto(node) {
    const state = photoStates.get(node);
    if (!state) return;
    photoStates.delete(node);
    node.remove();
    $('empty').hidden = photoStates.size > 0;
    if (selected === node) select(null);
    recordHistory();
  }
  $('remove').onclick = () => {
    if (!selected) return;
    if (photoStates.has(selected)) deletePhoto(selected);
    else { const pair=selected.dataset.pair ? getPair(selected) : null; if(pair)pair.remove(); selected.remove(); select(null); recordHistory(); }
  };
  $('clear').onclick = () => {
    items.replaceChildren();
    if (!photoStates.has(selected)) select(null);
    recordHistory();
  };
  function displayPhoto(node) {
    const state = photoStates.get(node);
    if (!state) return;
    const { source, crop } = state;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(source.naturalWidth * crop.w));
    canvas.height = Math.max(1, Math.round(source.naturalHeight * crop.h));
    canvas.getContext('2d').drawImage(source,
      source.naturalWidth * crop.x, source.naturalHeight * crop.y,
      source.naturalWidth * crop.w, source.naturalHeight * crop.h,
      0, 0, canvas.width, canvas.height);
    node.style.width = (state.baseWidth * crop.w) + 'px';
    node.style.height = (state.baseHeight * crop.h) + 'px';
    node.src = canvas.toDataURL('image/png');
    boundNode(node);
    select(node);
    $('empty').hidden = true;
  }
  $('camera').addEventListener('click', () => $('cameraInput').click());
  [$('upload'), $('cameraInput')].forEach((input) => input.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    const source = new Image();
    source.onload = () => {
      const maxWidth = paper.clientWidth * .45;
      const maxHeight = paper.clientHeight * .75;
      const ratio = Math.min(maxWidth / source.naturalWidth, maxHeight / source.naturalHeight);
      const baseWidth = source.naturalWidth * ratio;
      const baseHeight = source.naturalHeight * ratio;
      const node = document.createElement('img');
      node.className = 'photo';
      node.dataset.scale = '1';
      const offset = (photoStates.size % 5) * 18;
      node.style.left = clamp((paper.clientWidth - baseWidth) / 2 + offset, 0, paper.clientWidth - baseWidth) + 'px';
      node.style.top = clamp((paper.clientHeight - baseHeight) / 2 + offset, 0, paper.clientHeight - baseHeight) + 'px';
      photos.append(node);
      photoStates.set(node, { url, source, baseWidth, baseHeight,
        crop: { x: 0, y: 0, w: 1, h: 1 } });
      displayPhoto(node);
      recordHistory();
    };
    source.onerror = () => { URL.revokeObjectURL(url); alert('写真を読み込めませんでした'); };
    source.src = url;
    // Allow selecting the same file again.
    event.target.value = '';
  }));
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
    const xy = { nw: [0, 0], n: [.5, 0], ne: [1, 0], e: [1, .5], se: [1, 1], s: [.5, 1], sw: [0, 1], w: [0, .5] };
    positions.forEach((pos) => { handles[pos].style.left = xy[pos][0] * 100 + '%'; handles[pos].style.top = xy[pos][1] * 100 + '%'; });
  }
  function fitCropImage() {
    const maxW = cropStage.clientWidth, maxH = cropStage.clientHeight;
    const source = photoStates.get(cropTarget).source;
    const ratio = Math.min(maxW / source.naturalWidth, maxH / source.naturalHeight);
    imageRect = { w: source.naturalWidth * ratio, h: source.naturalHeight * ratio };
    imageRect.x = (maxW - imageRect.w) / 2;
    imageRect.y = (maxH - imageRect.h) / 2;
    Object.assign(cropImage.style, { left: imageRect.x + 'px', top: imageRect.y + 'px', width: imageRect.w + 'px', height: imageRect.h + 'px' });
    showCrop();
  }
  $('cropButton').onclick = () => {
    if (!photoStates.has(selected)) { alert('写真を選択してください'); return; }
    cropTarget = selected;
    const state = photoStates.get(cropTarget);
    editCrop = { ...state.crop };
    cropImage.src = state.url;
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
    if (pos.includes('w')) left = clamp(initial.x + dx, 0, right - .03);
    if (pos.includes('e')) right = clamp(initial.x + initial.w + dx, left + .03, 1);
    if (pos.includes('n')) top = clamp(initial.y + dy, 0, bottom - .03);
    if (pos.includes('s')) bottom = clamp(initial.y + initial.h + dy, top + .03, 1);
    editCrop = { x: left, y: top, w: right - left, h: bottom - top };
    showCrop();
  });
  ['pointerup', 'pointercancel'].forEach((name) => cropBox.addEventListener(name, () => { cropDrag = null; }));
  $('cropReset').onclick = () => { editCrop = { x: 0, y: 0, w: 1, h: 1 }; showCrop(); };
  $('cropCancel').onclick = () => { cropDialog.close(); cropTarget = null; };
  $('cropApply').onclick = () => {
    if (cropTarget && photoStates.has(cropTarget)) {
      photoStates.get(cropTarget).crop = { ...editCrop };
      displayPhoto(cropTarget);
    }
    cropDialog.close();
    cropTarget = null;
    recordHistory();
  };
  recordHistory();

  // =====================================
  // 印刷・PDF共通: 論理キャンバスを1枚のCanvasに描画
  // 将来PDF出力をサロゲートとして追加する際もこの関数をそのまま再利用可能
  // =====================================
  function renderPaperCanvas({ factor = 3 } = {}) {
    const w = paper.clientWidth || PAPER_WIDTH;
    const h = paper.clientHeight || PAPER_HEIGHT;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * factor);
    canvas.height = Math.round(h * factor);
    const ctx = canvas.getContext('2d');
    ctx.scale(factor, factor);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);

    // Photos are the backmost layer. Their displayed data URLs include crop edits.
    for (const image of photos.querySelectorAll('img.photo')) {
      const x = parseFloat(image.style.left) || 0;
      const y = parseFloat(image.style.top) || 0;
      const sc = scaleOf(image);
      if (image.complete && image.naturalWidth) {
        ctx.drawImage(image, x, y, image.offsetWidth * sc, image.offsetHeight * sc);
      }
    }

    // Preserve item stacking order. SVG arrows use their existing logical points.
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
        ctx.roundRect(0, 0, iw, ih, radius);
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
  }

  let cleanupTimer = null;
  function cleanupPrint() {
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      cleanupTimer = null;
    }
    document.body.classList.remove('raster-print');
    $('printSheet').replaceChildren();
  }
  window.addEventListener('afterprint', cleanupPrint);

  function preparePrintSheet() {
    const canvas = renderPaperCanvas({ factor: 3 });
    const image = document.createElement('img');
    image.className = 'print-raster';
    image.alt = 'ポジショニング用紙';
    image.src = canvas.toDataURL('image/png');
    const sheet = $('printSheet');
    sheet.replaceChildren(image);
    document.body.classList.add('raster-print');
  }

  window.addEventListener('beforeprint', () => {
    if (!$('printSheet').firstElementChild) {
      preparePrintSheet();
    }
  });

  $('print').onclick = () => {
    select(null);
    cleanupPrint();
    preparePrintSheet();

    const triggerPrint = () => {
      requestAnimationFrame(() => {
        window.print();
        cleanupTimer = setTimeout(cleanupPrint, 3000);
      });
    };
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(triggerPrint);
    } else {
      triggerPrint();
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
    const endObj = () => pushStr(`endobj\n`);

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
    const canvas = renderPaperCanvas({ factor: 3 });
    const jpegUrl = canvas.toDataURL('image/jpeg', 0.92);
    const jpegBytes = dataUrlToUint8Array(jpegUrl);
    const pdfBlob = buildSinglePagePdfFromJpeg(jpegBytes, canvas.width, canvas.height);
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
})();
