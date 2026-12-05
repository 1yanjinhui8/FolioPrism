/* ==========================================================================
   FolioPrism（棱阅）—— 阅读进度条、目录滚动高亮与图片灯箱
   ========================================================================== */

import { $, $$ } from '../core/dom.js';
import { state } from '../core/state.js';

export function updateProgress() {
  const doc = document.documentElement;
  const max = doc.scrollHeight - doc.clientHeight;
  const ratio = max > 0 ? (window.scrollY || doc.scrollTop) / max : 0;
  const pct = Math.min(100, Math.max(0, ratio * 100));
  $('#progress > i').style.width = pct.toFixed(2) + '%';
}

export function updateSpy() {
  if (!state.tocLinks.length) return;
  const offset = 90;
  let current = state.tocLinks[0];
  for (const item of state.tocLinks) {
    const top = item.h.getBoundingClientRect().top;
    if (top - offset <= 1) current = item;
    else break;
  }
  state.tocLinks.forEach((it) => it.a.classList.toggle('active', it === current));
}

export function onScroll() {
  updateProgress();
  updateSpy();
}

/* ---------------------------------------------------------------- 灯箱 */

export function openLightbox(index) {
  if (!state.lightboxItems.length) return;
  state.lightboxIndex = Math.max(0, Math.min(index, state.lightboxItems.length - 1));
  state.scale = 1; state.tx = 0; state.ty = 0;
  paintLightbox();
  $('#lightbox').hidden = false;
  document.body.style.overflow = 'hidden';
}

export function paintLightbox() {
  const item = state.lightboxItems[state.lightboxIndex];
  if (!item) return;
  const img = $('#lb-img');
  img.src = item.src;
  img.alt = item.caption || '';
  img.style.transform = 'translate(' + state.tx + 'px,' + state.ty + 'px) scale(' + state.scale + ')';
  $('#lb-caption').textContent = item.caption || '';
  $('#lb-count').textContent = (state.lightboxIndex + 1) + ' / ' + state.lightboxItems.length;
}

export function closeLightbox() {
  $('#lightbox').hidden = true;
  $('#lb-img').src = '';
  document.body.style.overflow = '';
}

export function stepLightbox(delta) {
  if (!state.lightboxItems.length) return;
  state.lightboxIndex = (state.lightboxIndex + delta + state.lightboxItems.length) % state.lightboxItems.length;
  state.scale = 1; state.tx = 0; state.ty = 0;
  paintLightbox();
}

export function initLightbox() {
  const lb = $('#lightbox');
  const img = $('#lb-img');

  $('.lb-backdrop', lb).addEventListener('click', closeLightbox);
  $('.lb-close', lb).addEventListener('click', closeLightbox);
  $('.lb-prev', lb).addEventListener('click', (e) => { e.stopPropagation(); stepLightbox(-1); });
  $('.lb-next', lb).addEventListener('click', (e) => { e.stopPropagation(); stepLightbox(1); });

  lb.addEventListener('wheel', (e) => {
    if (lb.hidden) return;
    e.preventDefault();
    state.scale = Math.min(6, Math.max(0.2, state.scale * (e.deltaY < 0 ? 1.12 : 0.89)));
    img.style.transform = 'translate(' + state.tx + 'px,' + state.ty + 'px) scale(' + state.scale + ')';
  }, { passive: false });

  let dragging = false, sx = 0, sy = 0;
  img.addEventListener('mousedown', (e) => {
    dragging = true; sx = e.clientX - state.tx; sy = e.clientY - state.ty;
    img.classList.add('dragging');
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    state.tx = e.clientX - sx;
    state.ty = e.clientY - sy;
    img.style.transform = 'translate(' + state.tx + 'px,' + state.ty + 'px) scale(' + state.scale + ')';
  });
  window.addEventListener('mouseup', () => {
    dragging = false;
    img.classList.remove('dragging');
  });

  document.addEventListener('keydown', (e) => {
    if (lb.hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') stepLightbox(-1);
    else if (e.key === 'ArrowRight') stepLightbox(1);
  });
}
