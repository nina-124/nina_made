import { PRIVATE_REPO, getJsonFile, putJsonFile, uploadImageFile, getRawFileBase64 } from '../github-api.js';
import { ICONS } from '../icons.js';
import { reorderById, bindDragReorder } from '../drag-reorder.js';
import { countStitches } from '../stitch-count.js';
import { initCrochetKeyboard } from '../crochet-keyboard.js';
import { applyTextColor, bindSeparatorColor, paletteColorAtCaret, setStickyColor } from '../typing-color.js';
import { TEXT_COLORS } from '../text-colors.js';
import { withClosingRound } from '../stitch-html.js';

const DATA_PATH = 'data/diagrams.json';

initCrochetKeyboard();

function htmlToText(html) {
  const div = document.createElement('div');
  div.innerHTML = String(html ?? '').replace(/<br\s*\/?>/gi, ' ');
  return div.textContent;
}

let cache = null;
let sha = null;
let editMode = false;
const imageSrcCache = new Map();

const LOCAL_IMG_CACHE_PREFIX = 'nina_craft_diagram_img:';

function getLocalImageCache(path) {
  try {
    return localStorage.getItem(LOCAL_IMG_CACHE_PREFIX + path);
  } catch {
    return null;
  }
}

function setLocalImageCache(path, dataUrl) {
  try {
    localStorage.setItem(LOCAL_IMG_CACHE_PREFIX + path, dataUrl);
  } catch {
    // 本機儲存空間已滿或無法使用時靜默略過，不影響功能，只是這張圖不會被快取
  }
}

function emptyData() {
  return { items: [] };
}

async function loadData(token) {
  if (cache) return cache;
  const result = await getJsonFile(PRIVATE_REPO, DATA_PATH, token);
  cache = result.data || emptyData();
  if (!cache.items) cache.items = [];
  sha = result.sha;
  return cache;
}

function findNode(path) {
  let node = cache;
  const trail = [];
  for (const id of path) {
    const found = (node.items || []).find((i) => i.id === id);
    if (!found) break;
    trail.push(found);
    node = found;
  }
  return { node, trail };
}

function slugify(name) {
  const base =
    name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/(^-|-$)/g, '') || 'item';
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// 複製一份圖解筆記：內容整份複製，但表格/列/圖文區塊都要換新 id，避免跟原本的筆記共用到同一個 id
function duplicatePattern(item) {
  const clone = JSON.parse(JSON.stringify(item));
  clone.id = slugify(item.name);
  clone.name = `${item.name}（複製）`;
  const rowIdMap = new Map();
  (clone.tables || []).forEach((table) => {
    table.id = newId();
    (table.rows || []).forEach((row) => {
      const oldRowId = row.id;
      row.id = newId();
      rowIdMap.set(oldRowId, row.id);
    });
  });
  (clone.blocks || []).forEach((block) => {
    block.id = newId();
    if (block.alignRow && rowIdMap.has(block.alignRow)) block.alignRow = rowIdMap.get(block.alignRow);
  });
  return clone;
}

function resizeImageToDataUrl(file, maxWidth = 800) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function resolveImageSrc(path, token) {
  if (!path) return null;
  if (imageSrcCache.has(path)) return imageSrcCache.get(path);
  const cached = getLocalImageCache(path);
  if (cached) {
    imageSrcCache.set(path, cached);
    return cached;
  }
  const base64 = await getRawFileBase64(PRIVATE_REPO, path, token);
  if (!base64) return null;
  const dataUrl = `data:image/jpeg;base64,${base64}`;
  imageSrcCache.set(path, dataUrl);
  setLocalImageCache(path, dataUrl);
  return dataUrl;
}

async function commitPendingImages(items, token) {
  await Promise.all(
    (items || []).map(async (item) => {
      const tasks = [];
      if (item.coverPending) {
        const path = `assets/img/${item.id}-cover.jpg`;
        const base64 = item.coverPending.split(',')[1];
        const coverDataUrl = item.coverPending;
        tasks.push(
          uploadImageFile(PRIVATE_REPO, path, base64, token, `更新圖解封面 ${item.name}`).then(() => {
            imageSrcCache.set(path, coverDataUrl);
            setLocalImageCache(path, coverDataUrl);
            item.cover = path;
            delete item.coverPending;
          })
        );
      }
      for (const block of item.blocks || []) {
        if (block.type === 'image' && block.content && block.content.startsWith('data:')) {
          const path = `assets/img/${item.id}-block-${block.id}.jpg`;
          const base64 = block.content.split(',')[1];
          const blockDataUrl = block.content;
          tasks.push(
            uploadImageFile(PRIVATE_REPO, path, base64, token, `更新圖解圖片 ${item.name}`).then(() => {
              imageSrcCache.set(path, blockDataUrl);
              setLocalImageCache(path, blockDataUrl);
              block.content = path;
            })
          );
        }
      }
      if (item.items) tasks.push(commitPendingImages(item.items, token));
      await Promise.all(tasks);
    })
  );
}

// 儲存一律排隊依序做：背景儲存還沒結束時又有下一次儲存，後者要等前者拿到新的 sha，否則會 409
let saveChain = Promise.resolve();
function queueSave(fn) {
  const run = saveChain.catch(() => {}).then(fn);
  saveChain = run;
  return run;
}

function commitCache(token, message) {
  return queueSave(async () => {
    const res = await putJsonFile(PRIVATE_REPO, DATA_PATH, cache, sha, token, message);
    sha = res.content.sha;
  });
}

function notifyEditModeChanged() {
  window.dispatchEvent(new CustomEvent('diagrams:editmode-changed'));
}

function notifyUpdated() {
  window.dispatchEvent(new CustomEvent('diagrams:updated'));
}

export function isEditMode() {
  return editMode;
}

// ---------- 給側邊欄（main.js）用來管理「目前這一層」的分類 ----------
export async function getCategoriesAt(path, token) {
  await loadData(token);
  let { node } = findNode(path);
  if (node.type === 'pattern') {
    node = findNode(path.slice(0, -1)).node;
  }
  return (node.items || []).filter((i) => i.type === 'category');
}

export function addCategoryAt(path, { name, coverPending }) {
  let { node } = findNode(path);
  if (node.type === 'pattern') {
    node = findNode(path.slice(0, -1)).node;
  }
  node.items = node.items || [];
  const newNode = { id: slugify(name), name, type: 'category', items: [] };
  if (coverPending) newNode.coverPending = coverPending;
  node.items.push(newNode);
  notifyUpdated();
}

export function deleteCategoryAt(path, id) {
  let { node } = findNode(path);
  if (node.type === 'pattern') {
    node = findNode(path.slice(0, -1)).node;
  }
  node.items = (node.items || []).filter((i) => i.id !== id);
  notifyUpdated();
}

export function reorderCategoriesAt(path, draggedId, targetId) {
  let { node } = findNode(path);
  if (node.type === 'pattern') {
    node = findNode(path.slice(0, -1)).node;
  }
  if (reorderById(node.items || [], draggedId, targetId)) notifyUpdated();
}

export function updateCategoryAt(path, id, { name, coverPending, removeCover }) {
  let { node } = findNode(path);
  if (node.type === 'pattern') {
    node = findNode(path.slice(0, -1)).node;
  }
  const category = (node.items || []).find((i) => i.id === id);
  if (!category) return;
  category.name = name;
  if (removeCover) {
    category.cover = null;
    delete category.coverPending;
  }
  if (coverPending) category.coverPending = coverPending;
  notifyUpdated();
}

// 在整棵分類樹裡找某個 id 的分類節點（不限層級）
function findCategoryById(items, id) {
  for (const item of items || []) {
    if (item.type !== 'category') continue;
    if (item.id === id) return item;
    const found = findCategoryById(item.items, id);
    if (found) return found;
  }
  return null;
}

// 把目前這一層裡的某個項目（分類或圖解筆記），搬到「整棵樹裡的任何一個分類」底下
export function moveItemToCategory(fromPath, itemId, toCategoryId) {
  if (itemId === toCategoryId) return;
  const { node: fromNode } = findNode(fromPath);
  const idx = (fromNode.items || []).findIndex((i) => i.id === itemId);
  if (idx === -1) return;
  const toCategory = findCategoryById(cache.items, toCategoryId);
  if (!toCategory) return;
  const [item] = fromNode.items.splice(idx, 1);
  toCategory.items = toCategory.items || [];
  toCategory.items.push(item);
  notifyUpdated();
}

// ---------- 給「圖解文本」匯出用 ----------
// 圖解筆記只能放在第二層以下的分類裡（和畫面上「＋ 圖解筆記」的限制一致），所以只列出這些分類，用 / 表示層級
function collectPatternDestinations(items, names) {
  let list = [];
  for (const item of items || []) {
    if (item.type !== 'category') continue;
    const trail = [...names, item.name];
    if (trail.length >= 2) list.push({ id: item.id, name: trail.join(' / ') });
    list = list.concat(collectPatternDestinations(item.items, trail));
  }
  return list;
}

export async function listPatternDestinations(token) {
  await loadData(token);
  return collectPatternDestinations(cache.items, []);
}

// 在指定分類底下新增一份圖解筆記並立即存檔；回傳筆記名稱
export async function addPatternToCategory(categoryId, { name, tables }, token) {
  await loadData(token);
  const category = findCategoryById(cache.items, categoryId);
  if (!category) throw new Error('找不到這個分類，請重新整理後再試');
  category.items = category.items || [];
  category.items.push({ id: slugify(name), name, type: 'pattern', yarnNote: '', tables, blocks: [] });
  await commitCache(token, `從圖解文本匯出「${name}」`);
  return name;
}

// 給「搬到分類…」下拉選單用：列出整棵樹裡所有分類（用 / 表示層級），並排除自己與自己底下的子分類（避免搬進自己形成循環）
function collectCategoryOptions(items, prefix, excludeIds) {
  let options = [];
  for (const item of items || []) {
    if (item.type !== 'category' || excludeIds.has(item.id)) continue;
    const label = prefix ? `${prefix} / ${item.name}` : item.name;
    options.push({ id: item.id, name: label });
    options = options.concat(collectCategoryOptions(item.items, label, excludeIds));
  }
  return options;
}

function collectSubtreeIds(item) {
  const ids = new Set([item.id]);
  for (const child of item.items || []) {
    if (child.type === 'category') collectSubtreeIds(child).forEach((id) => ids.add(id));
  }
  return ids;
}

export function openCategoryModal(onSubmit, existing) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal-box">
      <div class="modal-header"><span>${existing ? '編輯分類' : '新增分類'}</span><span class="close-x">&#10005;</span></div>
      <div class="modal-body">
        <label>分類名稱 <input type="text" name="name" value="${existing?.name || ''}" placeholder="請輸入名稱"></label>
        <label>封面照片（${existing ? '不選則維持原圖' : '選填'}） <input type="file" name="cover" accept="image/*"></label>
        ${
          existing?.cover
            ? `<label style="flex-direction:row; align-items:center; gap:8px; font-weight:400;">
                <input type="checkbox" name="removeCover"> 移除目前的照片
               </label>`
            : ''
        }
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-cancel>取消</button>
          <button type="button" class="btn btn-primary" data-submit>${existing ? '儲存' : '新增'}</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('.close-x').addEventListener('click', close);
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  overlay.querySelector('[data-submit]').addEventListener('click', async () => {
    const name = overlay.querySelector('input[name="name"]').value.trim();
    if (!name) return;
    const file = overlay.querySelector('input[name="cover"]').files[0];
    const coverPending = file ? await resizeImageToDataUrl(file) : null;
    const removeCover = overlay.querySelector('input[name="removeCover"]')?.checked || false;
    onSubmit({ name, coverPending, removeCover });
    close();
  });
}

// ---------- 新增圖解筆記 彈窗（主畫面「＋」用，只建圖解筆記，不建分類）----------
function openPatternModal(onSubmit) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal-box">
      <div class="modal-header"><span>新增圖解筆記</span><span class="close-x">&#10005;</span></div>
      <div class="modal-body">
        <label>名稱 <input type="text" name="name" placeholder="請輸入名稱"></label>
        <label>封面照片（選填） <input type="file" name="cover" accept="image/*"></label>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-cancel>取消</button>
          <button type="button" class="btn btn-primary" data-submit>新增</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('.close-x').addEventListener('click', close);
  overlay.querySelector('[data-cancel]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  overlay.querySelector('[data-submit]').addEventListener('click', async () => {
    const name = overlay.querySelector('input[name="name"]').value.trim();
    if (!name) return;
    const file = overlay.querySelector('input[name="cover"]').files[0];
    const coverPending = file ? await resizeImageToDataUrl(file) : null;
    onSubmit({ name, coverPending });
    close();
  });
}

// ---------- 巢狀分類樹畫面 ----------
function renderCrumb(trail, ctx) {
  const crumbs = [
    `<span class="crumb" data-path="">圖解</span>`,
    ...trail.map(
      (n, i) =>
        `<span class="sep">|</span><span class="crumb" data-path="${trail
          .slice(0, i + 1)
          .map((t) => t.id)
          .join('/')}">${n.name}</span>`
    ),
  ].join('');
  return `<div class="breadcrumb">${crumbs}</div>`;
}

function bindCrumb(container, ctx) {
  container.querySelectorAll('.crumb').forEach((el) => {
    el.addEventListener('click', () => {
      const p = el.dataset.path ? el.dataset.path.split('/') : [];
      ctx.navigate(['diagrams', ...p]);
    });
  });
}

async function renderTree(container, node, path, trail, ctx) {
  const items = node.items || [];

  container.innerHTML = `
    <div class="topbar">
      ${renderCrumb(trail, ctx)}
      <button class="icon-btn ${editMode ? 'confirm' : ''}" id="edit-toggle">${
    editMode ? ICONS.check : ICONS.pencil
  }</button>
    </div>
    <div class="card-grid">
      ${items
        .map(
          (item) => `
        <div class="card" data-id="${item.id}">
          ${
            editMode
              ? `<span class="drag-handle">${ICONS.grip}</span>
                 <button class="del-btn" data-del="${item.id}" style="right:-8px;">&#10005;</button>
                 ${
                   item.type === 'category'
                     ? `<button class="del-btn" data-edit-cat="${item.id}" style="right:22px; color:var(--green-700);">${ICONS.pencil}</button>`
                     : `<button class="del-btn" data-copy-pattern="${item.id}" style="right:22px; color:var(--green-700);" title="複製圖解筆記">${ICONS.copy}</button>`
                 }`
              : ''
          }
          <div class="card-thumb" data-thumb="${item.id}">${item.type === 'category' ? ICONS.folder : ''}</div>
          <div class="card-name">${item.name}</div>
          ${
            editMode
              ? (() => {
                  const excludeIds = item.type === 'category' ? collectSubtreeIds(item) : new Set();
                  const options = collectCategoryOptions(cache.items, '', excludeIds);
                  return options.length
                    ? `<select class="card-move-select" data-move-id="${item.id}">
                        <option value="">搬到分類…</option>
                        ${options.map((c) => `<option value="${c.id}">${c.name}</option>`).join('')}
                      </select>`
                    : '';
                })()
              : ''
          }
        </div>`
        )
        .join('')}
      ${
        editMode && path.length > 1
          ? `<div class="card card-add card-add-labeled" id="add-card" title="新增圖解筆記">&#65291; 圖解筆記</div>`
          : ''
      }
      ${
        editMode
          ? `<div class="card card-add card-add-labeled" id="add-category-card" title="新增分類">&#65291; 分類</div>`
          : ''
      }
    </div>
    ${!items.length && !editMode ? `<div class="empty-hint">目前還沒有內容</div>` : ''}
  `;

  bindCrumb(container, ctx);

  container.querySelectorAll('.card[data-id]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (editMode) {
        // 編輯模式下卡片上還有拖曳把手、下拉選單等其他操作，只有點縮圖才會進入筆記本身
        if (!e.target.closest('.card-thumb')) return;
      } else if (e.target.closest('[data-del], [data-edit-cat], [data-copy-pattern], .drag-handle, select')) {
        return;
      }
      ctx.navigate(['diagrams', ...path, el.dataset.id]);
    });
  });

  container.querySelectorAll('[data-move-id]').forEach((sel) => {
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', () => {
      const targetId = sel.value;
      if (targetId) moveItemToCategory(path, sel.dataset.moveId, targetId);
    });
  });

  container.querySelectorAll('[data-copy-pattern]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const original = items.find((i) => i.id === el.dataset.copyPattern);
      if (!original) return;
      node.items.push(duplicatePattern(original));
      renderTree(container, node, path, trail, ctx);
    });
  });

  if (editMode) {
    bindDragReorder(
      Array.from(container.querySelectorAll('.card[data-id]')),
      (el) => el.dataset.id,
      (draggedId, targetId) => {
        reorderById(node.items, draggedId, targetId);
        renderTree(container, node, path, trail, ctx);
      },
      'application/x-diagram-item'
    );
  }

  container.querySelectorAll('[data-del]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      node.items = (node.items || []).filter((i) => i.id !== el.dataset.del);
      renderTree(container, node, path, trail, ctx);
    });
  });

  container.querySelectorAll('[data-edit-cat]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const category = node.items.find((i) => i.id === el.dataset.editCat);
      openCategoryModal(
        ({ name, coverPending, removeCover }) => {
          category.name = name;
          if (removeCover) {
            category.cover = null;
            delete category.coverPending;
          }
          if (coverPending) category.coverPending = coverPending;
          renderTree(container, node, path, trail, ctx);
        },
        category
      );
    });
  });

  const addCard = container.querySelector('#add-card');
  if (addCard) {
    addCard.addEventListener('click', () => {
      openPatternModal(({ name, coverPending }) => {
        const newNode = { id: slugify(name), name, type: 'pattern', yarnNote: '', tables: [], blocks: [] };
        if (coverPending) newNode.coverPending = coverPending;
        node.items = node.items || [];
        node.items.push(newNode);
        renderTree(container, node, path, trail, ctx);
      });
    });
  }

  const addCategoryCard = container.querySelector('#add-category-card');
  if (addCategoryCard) {
    addCategoryCard.addEventListener('click', () => {
      openCategoryModal(({ name, coverPending }) => {
        const newNode = { id: slugify(name), name, type: 'category', items: [] };
        if (coverPending) newNode.coverPending = coverPending;
        node.items = node.items || [];
        node.items.push(newNode);
        renderTree(container, node, path, trail, ctx);
      });
    });
  }

  bindEditToggle(container, ctx, () => renderTree(container, node, path, trail, ctx));

  for (const item of items) {
    if (!item.cover && !item.coverPending) continue;
    const src = item.coverPending || (await resolveImageSrc(item.cover, ctx.token));
    if (!src) continue;
    const thumb = container.querySelector(`[data-thumb="${item.id}"]`);
    if (thumb) thumb.innerHTML = `<img src="${src}" alt="${item.name}">`;
  }
}

function bindEditToggle(container, ctx, rerender) {
  const editToggle = container.querySelector('#edit-toggle');
  if (!editToggle) return;
  editToggle.addEventListener('click', async () => {
    editToggle.disabled = true;
    try {
      if (!editMode) {
        editMode = true;
        notifyEditModeChanged();
        await rerender();
        return;
      }
      await commitPendingImages(cache.items, ctx.token);
      await commitCache(ctx.token, '更新圖解分類');
      editMode = false;
      notifyEditModeChanged();
      await rerender();
    } catch (e) {
      alert(e.message);
      editToggle.disabled = false;
    }
  });
}

// ---------- 圖解筆記詳細頁（表格 + 圖文區塊）----------
let savedSelectionRange = null;

function saveSelectionRange() {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    savedSelectionRange = sel.getRangeAt(0).cloneRange();
  }
}

function renderColorPalette() {
  const colors = TEXT_COLORS.map((c) => c.hex); // 和圖解文本相同的三個換色
  return `
    <div class="color-palette">
      <span class="palette-label" title="選取文字會直接變色；只點游標的話，接下來打的字就是這個顏色（先選色再打字）">文字顏色：</span>
      <button type="button" class="color-swatch" data-color="default" title="黑色（預設）" style="background:#1f2a1e"></button>
      ${colors
        .map(
          (c, i) => `<button type="button" class="color-swatch" data-color="${c}" title="${TEXT_COLORS[i].name}" style="background:${c}"></button>`
        )
        .join('')}
      <div class="color-custom-form">
        <input type="text" class="color-custom" data-color-custom placeholder="#RRGGBB" maxlength="7">
        <button type="button" class="color-custom-preview" data-color-preview title="套用此色碼" disabled></button>
      </div>
    </div>
  `;
}

function renderTocNav(tables) {
  return `
    <div class="diagram-toc">
      ${tables
        .map(
          (t, i) =>
            `${i > 0 ? '<span class="sep">|</span>' : ''}<span class="toc-item" data-jump="${t.id}">${t.part}</span>`
        )
        .join('')}
    </div>
  `;
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function closestCellEdit(node) {
  while (node && node.nodeType !== 1) node = node.parentNode;
  return node ? node.closest('.cell-edit') : null;
}

function bindColorPalette(container) {
  const applyColor = (color) => {
    setStickyColor(color === 'default' ? null : color); // 沒再點別的顏色前，新的一列、逗號後面也用這個顏色
    // 游標（或選取）在儲存格裡：有選取 → 選取的字變色；只有游標 → 接下來打的字用這個顏色（先選色再打字）
    const live = closestCellEdit(window.getSelection().anchorNode);
    if (live) {
      applyTextColor(live, color === 'default' ? null : color);
      return;
    }
    // 游標不在儲存格裡（例如手機上選取後焦點被搶走）：沿用最後一次選取的範圍
    const range = savedSelectionRange;
    if (!range || color === 'default') return;
    const cell = closestCellEdit(range.commonAncestorContainer);
    if (!cell) return;
    const span = document.createElement('span');
    span.style.color = color;
    try {
      range.surroundContents(span);
      span.querySelectorAll('[style]').forEach((el) => { el.style.color = ''; });
    } catch {
      const frag = range.extractContents();
      frag.querySelectorAll('[style]').forEach((el) => { el.style.color = ''; });
      span.appendChild(frag);
      range.insertNode(span);
    }
    cell.dispatchEvent(new Event('input', { bubbles: true }));
    savedSelectionRange = null;
  };
  container.querySelectorAll('.color-swatch').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      applyColor(btn.dataset.color);
      markCurrentColor();
    });
  });

  // 游標處目前的字色，對應的色點加上外框；游標不在儲存格裡就全部取消；自訂色碼不在色點裡，也全部取消
  const toHex = (rgb) => {
    const m = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(rgb);
    return m ? `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}` : String(rgb).toLowerCase();
  };
  const markCurrentColor = () => {
    const cell = closestCellEdit(window.getSelection().anchorNode);
    const inCell = cell && container.contains(cell);
    const now = inCell ? toHex(paletteColorAtCaret(cell)) : null;
    const base = inCell ? toHex(getComputedStyle(cell).color) : null;
    container.querySelectorAll('.color-swatch').forEach((el) => {
      const hex = el.dataset.color === 'default' ? base : el.dataset.color;
      el.classList.toggle('is-current', inCell && hex === now);
    });
  };
  // 色盤懸浮在正在輸入的那一列旁邊（那一列的上方；上方放不下就放下方），隨著游標與捲動移動。
  // 游標離開儲存格（例如去輸入色碼）時留在原處，不會在點色盤前消失。
  const palette = container.querySelector('.color-palette');
  let activeRow = null;
  const placePalette = () => {
    if (!palette || !activeRow || !activeRow.isConnected) return;
    if (window.matchMedia('(max-width: 720px), (hover: none) and (pointer: coarse) and (max-width: 1100px)').matches) return; // 手機版面維持原本的色盤
    const rect = activeRow.getBoundingClientRect();
    const ck = document.querySelector('.ck-panel:not([hidden])');
    const bottomLimit = ck ? ck.getBoundingClientRect().top : window.innerHeight;
    const h = palette.offsetHeight;
    // 垂直排列在那一列的左邊，高度對齊那一列；左邊放不下就貼著畫面左緣
    const top = Math.max(8, Math.min(rect.top + rect.height / 2 - h / 2, bottomLimit - h - 8));
    palette.style.top = `${top}px`;
    palette.style.left = `${Math.max(4, rect.left - palette.offsetWidth - 4)}px`;
    palette.classList.add('is-floating');
  };
  const onSelectionChange = () => {
    if (!container.isConnected) {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('scroll', placePalette, true);
      window.removeEventListener('resize', placePalette);
      return;
    }
    markCurrentColor();
    const cell = closestCellEdit(window.getSelection().anchorNode);
    const row = cell && container.contains(cell) ? cell.closest('[data-row]') : null;
    if (row) {
      activeRow = row;
      placePalette();
    }
  };
  document.addEventListener('selectionchange', onSelectionChange);
  window.addEventListener('scroll', placePalette, true);
  window.addEventListener('resize', placePalette);
  const custom = container.querySelector('[data-color-custom]');
  const preview = container.querySelector('[data-color-preview]');
  if (custom && preview) {
    const sync = () => {
      const value = custom.value.trim();
      const valid = HEX_COLOR_RE.test(value);
      preview.disabled = !valid;
      preview.style.background = valid ? value : '';
    };
    custom.addEventListener('input', sync);
    sync();
    preview.addEventListener('mousedown', (e) => e.preventDefault());
    preview.addEventListener('click', () => {
      const value = custom.value.trim();
      if (HEX_COLOR_RE.test(value)) applyColor(value);
    });
  }
}

function renderRowAttachment(block) {
  const width = block.width || 150;
  return `
    <div class="row-attach" data-block="${block.id}">
      ${editMode ? `<button class="del-btn" data-del-block>&#10005;</button>` : ''}
      ${
        block.type === 'image'
          ? `<div class="block-image" data-block-thumb="${block.id}" style="width:${width}px;"></div>
             ${
               editMode
                 ? `<input type="file" accept="image/*" data-block-file>
                    <label class="block-size">大小(px) <input type="number" min="40" max="600" step="10" value="${width}" data-block-width></label>`
                 : ''
             }`
          : editMode
            ? `<textarea data-block-text>${block.content || ''}</textarea>`
            : `<p class="block-text">${(block.content || '').replace(/\n/g, '<br>')}</p>`
      }
    </div>
  `;
}

function renderRowAttachments(rowBlocks) {
  return `
    <div class="row-attachments">
      ${rowBlocks.map(renderRowAttachment).join('')}
      ${
        editMode
          ? `<div class="row-attach-add">
              <button type="button" class="link-btn" data-add-row-image>&#65291;圖片</button>
              <button type="button" class="link-btn" data-add-row-text>&#65291;文字</button>
            </div>`
          : ''
      }
    </div>
  `;
}

function renderTableSection(table, node) {
  const rowsHtml = table.rows
    .map((row) => {
      const rowBlocks = node.blocks.filter((b) => b.alignRow === row.id);
      return `
      <div class="diagram-grid-row" data-row="${row.id}">
        <div class="cell cell-center">${
          editMode
            ? `<span class="cell-edit" contenteditable="true" data-field="round" inputmode="none" virtualkeyboardpolicy="manual">${row.round || ''}</span>`
            : `<span>${row.round || ''}</span>`
        }</div>
        <div class="cell">${
          editMode
            ? `<span class="cell-edit" contenteditable="true" data-field="stitch" inputmode="none" virtualkeyboardpolicy="manual">${row.stitch || ''}</span>`
            : `<span>${withClosingRound(row.stitch || '')}</span>`
        }</div>
        <div class="cell cell-center">${
          editMode
            ? `<span class="cell-edit" contenteditable="true" data-field="total" inputmode="none" virtualkeyboardpolicy="manual">${row.total || ''}</span>`
            : `<span>${row.total || ''}</span>`
        }</div>
        ${editMode ? `<div class="cell"><button class="del-btn" data-del-row style="position:static;">&#10005;</button></div>` : ''}
        <div class="cell attach-cell">${renderRowAttachments(rowBlocks)}</div>
      </div>`;
    })
    .join('');

  return `
    <div class="diagram-table" data-table="${table.id}">
      <div class="diagram-table-head">
        ${
          editMode
            ? `<input type="text" class="part-name" value="${table.part}" data-field="part" placeholder="標題">
               <input type="text" class="part-note" value="${table.note || ''}" data-field="note" placeholder="說明">
               <button class="del-btn" data-del-table style="position:static;">&#10005;</button>`
            : `<h3>${table.part}</h3>
               ${table.note ? `<span class="part-note-text">${table.note}</span>` : ''}`
        }
      </div>
      <div class="diagram-grid ${editMode ? 'is-editing' : ''}">
        <div class="diagram-grid-row diagram-grid-head">
          <div class="cell cell-center">圈數</div><div class="cell">針法</div><div class="cell cell-center">總針數</div>${editMode ? '<div class="cell"></div>' : ''}<div class="cell">補充圖文</div>
        </div>
        ${rowsHtml}
      </div>
      ${editMode ? `<button class="btn btn-secondary" data-add-row style="margin-top:8px;">&#65291; 新增列</button>` : ''}
    </div>
  `;
}

function bindTableSection(container, table, node, onStructureChange) {
  const el = container.querySelector(`[data-table="${table.id}"]`);
  if (!el) return;

  el.querySelectorAll('[contenteditable][data-field]').forEach((cell) => {
    if (cell.dataset.field === 'stitch' || cell.dataset.field === 'round') bindSeparatorColor(cell); // 逗號一律黑色；空白欄位（新的一列）沿用最後選的顏色
    cell.addEventListener('input', () => {
      const rowId = cell.closest('[data-row]').dataset.row;
      const row = table.rows.find((r) => r.id === rowId);
      row[cell.dataset.field] = cell.innerHTML;
      if (cell.dataset.field === 'stitch') {
        // 針法能解析就自動填總針數；解析不了（或清空）就保留原本手填的數字
        const text = htmlToText(cell.innerHTML).trim();
        const total = text ? countStitches(text) : null;
        if (total !== null) {
          row.total = total > 0 ? String(total) : ''; // 只有鎖針的圈（例如 15CH 起針）不算針目，總針數留空
          cell.closest('[data-row]').querySelector('[data-field="total"]').textContent = row.total;
        }
      }
    });
    cell.addEventListener('mouseup', saveSelectionRange);
    cell.addEventListener('keyup', saveSelectionRange);
  });

  el.querySelectorAll('[data-del-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rowId = btn.closest('[data-row]').dataset.row;
      table.rows = table.rows.filter((r) => r.id !== rowId);
      node.blocks = node.blocks.filter((b) => b.alignRow !== rowId);
      onStructureChange();
    });
  });

  const partInput = el.querySelector('input.part-name');
  if (partInput) {
    partInput.addEventListener('input', () => {
      table.part = partInput.value;
    });
  }

  const partNoteInput = el.querySelector('input.part-note');
  if (partNoteInput) {
    partNoteInput.addEventListener('input', () => {
      table.note = partNoteInput.value;
    });
  }

  const delTableBtn = el.querySelector('[data-del-table]');
  if (delTableBtn) {
    delTableBtn.addEventListener('click', () => {
      onStructureChange({ removeTable: table.id });
    });
  }

  const addRowBtn = el.querySelector('[data-add-row]');
  if (addRowBtn) {
    addRowBtn.addEventListener('click', () => {
      // 新的一列沿用上一列圈數的顏色（重新整理後「最後選的顏色」會歸零，不能只靠它）
      const lastRound = [...el.querySelectorAll('[data-row] [data-field="round"]')].pop();
      const colored = lastRound?.querySelector('[style*="color"]');
      const m = colored && /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(getComputedStyle(colored).color);
      setStickyColor(m ? `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}` : null);
      table.rows.push({ id: newId(), round: '', stitch: '', total: '' });
      onStructureChange();
    });
  }

  el.querySelectorAll('[data-add-row-image]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rowId = btn.closest('[data-row]').dataset.row;
      node.blocks.push({ id: newId(), type: 'image', content: '', alignRow: rowId });
      onStructureChange();
    });
  });

  el.querySelectorAll('[data-add-row-text]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rowId = btn.closest('[data-row]').dataset.row;
      node.blocks.push({ id: newId(), type: 'text', content: '', alignRow: rowId });
      onStructureChange();
    });
  });

  el.querySelectorAll('[data-del-block]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const blockId = btn.closest('[data-block]').dataset.block;
      node.blocks = node.blocks.filter((b) => b.id !== blockId);
      onStructureChange();
    });
  });
}

async function bindRowAttachments(container, node, ctx) {
  for (const block of node.blocks) {
    const el = container.querySelector(`[data-block="${block.id}"]`);
    if (!el) continue;
    if (block.type === 'text') {
      const textarea = el.querySelector('[data-block-text]');
      if (textarea) {
        textarea.addEventListener('input', () => {
          block.content = textarea.value;
        });
      }
    } else if (block.type === 'image') {
      const thumb = el.querySelector('[data-block-thumb]');
      const fileInput = el.querySelector('[data-block-file]');
      const widthInput = el.querySelector('[data-block-width]');
      if (fileInput) {
        fileInput.addEventListener('change', async () => {
          const file = fileInput.files[0];
          if (!file) return;
          block.content = await resizeImageToDataUrl(file, 600);
          if (thumb) thumb.innerHTML = `<img src="${block.content}" alt="">`;
        });
      }
      if (widthInput) {
        widthInput.addEventListener('input', () => {
          block.width = Number(widthInput.value) || 150;
          if (thumb) thumb.style.width = `${block.width}px`;
        });
      }
      if (thumb) {
        const src = block.content?.startsWith('data:')
          ? block.content
          : await resolveImageSrc(block.content, ctx.token);
        if (src) thumb.innerHTML = `<img src="${src}" alt="">`;
      }
    }
  }
}

async function renderPatternEditor(container, node, trail, ctx) {
  node.tables = node.tables || [];
  node.blocks = node.blocks || [];

  const rerender = () => renderPatternEditor(container, node, trail, ctx);

  container.innerHTML = `
    <div class="topbar">
      ${renderCrumb(trail, ctx)}
      ${!editMode ? `<button class="icon-btn" id="print-btn" title="列印/匯出 PDF">${ICONS.printer}</button>` : ''}
      <button class="icon-btn ${editMode ? 'confirm floating-confirm' : ''}" id="edit-toggle">${
    editMode ? ICONS.check : ICONS.pencil
  }</button>
    </div>
    <div id="print-area">
      <div class="diagram-top">
        <div class="diagram-top-left">
          ${
            editMode
              ? `<input type="text" id="pattern-name" class="work-detail-name-input" value="${node.name}" placeholder="請輸入名稱">`
              : `<h2 class="work-detail-name">${node.name}</h2>`
          }
          <div class="diagram-yarn">
            <label style="font-weight:700;">補充說明</label>
            ${
              editMode
                ? `<textarea id="yarn-note" style="width:100%; min-height:80px; border-radius:10px; border:1px solid #c7d8b8; padding:10px; font-family:inherit;">${node.yarnNote || ''}</textarea>`
                : `<p class="block-text">${(node.yarnNote || '（尚未填寫）').replace(/\n/g, '<br>')}</p>`
            }
          </div>
        </div>
        <div class="diagram-cover">
          <img data-cover-img alt="${node.name}" style="display:none; width:${node.coverWidth ? node.coverWidth + 'px' : '100%'};">
          ${
            editMode
              ? `<label class="diagram-cover-edit">${node.cover || node.coverPending ? '更換照片' : '新增照片'}<input type="file" accept="image/*" data-cover-file></label>
                 <label class="block-size" style="justify-content:center;">大小(px) <input type="number" min="60" max="600" step="10" value="${node.coverWidth || 220}" data-cover-width></label>`
              : ''
          }
        </div>
      </div>
      ${
        editMode
          ? `<div class="diagram-toolbar">
              ${renderColorPalette()}
              ${node.tables.length > 1 ? renderTocNav(node.tables) : ''}
            </div>`
          : node.tables.length > 1
            ? renderTocNav(node.tables)
            : ''
      }
      <div class="diagram-tables">
        ${node.tables.map((t) => renderTableSection(t, node)).join('')}
        ${editMode ? `<button class="btn btn-secondary" id="add-table">&#65291; 新增部位表格</button>` : ''}
      </div>
    </div>
  `;

  bindCrumb(container, ctx);
  if (editMode) bindColorPalette(container);

  container.querySelectorAll('[data-jump]').forEach((el) => {
    el.addEventListener('click', () => {
      container.querySelector(`.diagram-table[data-table="${el.dataset.jump}"]`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    });
  });

  const printBtn = container.querySelector('#print-btn');
  if (printBtn) {
    printBtn.addEventListener('click', () => {
      const originalTitle = document.title;
      document.title = node.name || originalTitle;
      window.print();
      document.title = originalTitle;
    });
  }

  const yarnNote = container.querySelector('#yarn-note');
  if (yarnNote) yarnNote.addEventListener('input', () => (node.yarnNote = yarnNote.value));

  const nameInput = container.querySelector('#pattern-name');
  if (nameInput) {
    nameInput.addEventListener('input', () => {
      node.name = nameInput.value;
    });
  }

  const coverImg = container.querySelector('[data-cover-img]');
  const coverFile = container.querySelector('[data-cover-file]');
  const coverWidthInput = container.querySelector('[data-cover-width]');
  if (coverFile) {
    coverFile.addEventListener('change', async () => {
      const file = coverFile.files[0];
      if (!file) return;
      node.coverPending = await resizeImageToDataUrl(file, 900);
      if (coverImg) {
        coverImg.src = node.coverPending;
        coverImg.style.display = 'block';
      }
    });
  }
  if (coverWidthInput) {
    coverWidthInput.addEventListener('input', () => {
      node.coverWidth = Number(coverWidthInput.value) || 220;
      if (coverImg) coverImg.style.width = `${node.coverWidth}px`;
    });
  }
  if (coverImg) {
    const src = node.coverPending || (await resolveImageSrc(node.cover, ctx.token));
    if (src) {
      coverImg.src = src;
      coverImg.style.display = 'block';
    }
  }

  const onTableStructureChange = (action) => {
    if (action?.removeTable) {
      const removedRowIds = new Set(
        (node.tables.find((t) => t.id === action.removeTable)?.rows || []).map((r) => r.id)
      );
      node.tables = node.tables.filter((t) => t.id !== action.removeTable);
      node.blocks = node.blocks.filter((b) => !removedRowIds.has(b.alignRow));
    }
    rerender();
  };
  node.tables.forEach((t) => bindTableSection(container, t, node, onTableStructureChange));
  await bindRowAttachments(container, node, ctx);

  if (editMode) {
    // 表格本身不再直接可拖曳（避免跟選取文字/點擊儲存格互相干擾），只能透過上方標題導覽列拖曳排序
    bindDragReorder(
      Array.from(container.querySelectorAll('.toc-item[data-jump]')),
      (el) => el.dataset.jump,
      (draggedId, targetId) => {
        reorderById(node.tables, draggedId, targetId);
        rerender();
      }
    );
  }

  const addTableBtn = container.querySelector('#add-table');
  if (addTableBtn) {
    addTableBtn.addEventListener('click', () => {
      setStickyColor(null); // 新部位從黑色開始，不沿用上個部位最後選的字色
      node.tables.push({ id: newId(), part: '新部位', rows: [] });
      rerender();
    });
  }

  const editToggle = container.querySelector('#edit-toggle');
  editToggle.addEventListener('click', async () => {
    editToggle.disabled = true;
    try {
      if (!editMode) {
        editMode = true;
        notifyEditModeChanged();
        await rerender();
        return;
      }
      // 先離開編輯模式，儲存在背景進行（寫入 GitHub 要約 1 秒，不讓畫面等）
      const hash = location.hash;
      const saving = queueSave(() => commitPendingImages(cache.items, ctx.token)).then(() =>
        commitCache(ctx.token, `更新圖解「${node.name}」`)
      );
      editMode = false;
      notifyEditModeChanged();
      await rerender();
      saving.catch((e) => {
        alert(`儲存失敗：${e.message}`);
        // 還停在同一頁才回到編輯模式，讓修改還看得到、可以再按一次儲存
        if (location.hash === hash) {
          editMode = true;
          notifyEditModeChanged();
          rerender();
        }
      });
    } catch (e) {
      alert(e.message);
      editToggle.disabled = false;
    }
  });
}

export async function renderDiagramsView(container, path, ctx) {
  await loadData(ctx.token);
  const { node, trail } = findNode(path);

  if (node.type === 'pattern') {
    await renderPatternEditor(container, node, trail, ctx);
    return;
  }

  await renderTree(container, node, path, trail, ctx);
}
