/**
 * 全屏图片与 Mermaid 矢量图看图器（现代无滚动条画布模式）。
 *
 * 交互约定（均为多轮打磨后的定制需求）：
 * 1. 默认打开尺寸：图片若能放进视口则 100% 原尺寸展示，超出则自动适应视口（默认绝不放大发虚）；
 * 2. 缩放控制：每次滚轮或点击 ± 固定步进 5%（0.05），滚轮缩放以鼠标光标为锚点；
 * 3. 100% / 自动适应切换：点击百分比按钮、双击画布或按 `0` 键仅判断 `scale` 是否为 100%（忽略平移偏移 `panX/panY`），确保拖动后再次点击依然正常切回自动适应；
 * 4. Mermaid 克隆细节：必须将 Mermaid SVG 内部 `#id` 整体替换为 `${origId}-lb`，严禁直接删除 `id`，否则内联作用域样式失效导致节点变黑块；
 * 5. Mermaid 文字可选中复制：点击/拖拽命中 `<text>`、`<tspan>`、`<foreignObject>` 等文本节点时不触发画布拖动与双击缩放，让原生选区复制与空白处小手拖拽共存。
 */

interface GalleryItem {
  kind: 'img' | 'svg';
  el: HTMLImageElement | SVGSVGElement;
}

const ZOOM_STEP = 0.05;
const MIN_SCALE = 0.2;
const MAX_SCALE = 5.0;

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(s * 100) / 100));
}

function getSvgNaturalSize(svg: SVGSVGElement): { w: number; h: number } {
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { w: parts[2], h: parts[3] };
    }
  }
  const rect = svg.getBoundingClientRect();
  return { w: Math.max(rect.width, 320), h: Math.max(rect.height, 200) };
}

function getGalleryItems(): GalleryItem[] {
  const nodes = Array.from(
    document.querySelectorAll<HTMLImageElement | SVGSVGElement>(
      '.prose img, .prose .mermaid-svg-wrap svg'
    )
  );
  const items: GalleryItem[] = [];
  for (const node of nodes) {
    if (node.tagName.toLowerCase() === 'img') {
      if (node.closest('.mermaid-block')) continue;
      items.push({ kind: 'img', el: node as HTMLImageElement });
    } else {
      items.push({ kind: 'svg', el: node as SVGSVGElement });
    }
  }
  return items;
}

export function initImageLightbox(): void {
  const overlay = document.getElementById('image-lightbox');
  const stage = document.getElementById('lightbox-stage');
  const canvas = document.getElementById('lightbox-canvas');
  const imgEl = document.getElementById('lightbox-img') as HTMLImageElement | null;
  const svgCard = document.getElementById('lightbox-svg-card');
  const counterEl = document.getElementById('lightbox-counter');
  const captionEl = document.getElementById('lightbox-caption');
  const dimsEl = document.getElementById('lightbox-dims');
  const prevBtn = document.getElementById('lightbox-prev') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('lightbox-next') as HTMLButtonElement | null;
  const closeBtn = document.getElementById('lightbox-close-btn');
  const zoomBtn = document.getElementById('lightbox-zoom-btn');
  const zoomInBtn = document.getElementById('lightbox-zoom-in');
  const zoomOutBtn = document.getElementById('lightbox-zoom-out');

  if (!overlay || !stage || !canvas || !imgEl || !svgCard) return;

  let gallery: GalleryItem[] = [];
  let currentIdx = 0;
  let currentKind: 'img' | 'svg' = 'img';
  let baseW = 0;
  let baseH = 0;
  let defaultScale = 1;
  let scale = 1;
  let panX = 0;
  let panY = 0;

  let isDragging = false;
  let didDrag = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginPanX = 0;
  let dragOriginPanY = 0;

  const renderTransform = () => {
    if (!baseW || !baseH) return;
    const w = Math.max(1, Math.round(baseW * scale));
    const h = Math.max(1, Math.round(baseH * scale));

    if (currentKind === 'svg') {
      const svg = svgCard.querySelector('svg');
      if (svg) {
        svg.style.width = `${w}px`;
        svg.style.height = `${h}px`;
      }
    } else {
      imgEl.style.width = `${w}px`;
      imgEl.style.height = `${h}px`;
    }

    canvas.style.transform = `translate(${Math.round(panX)}px, ${Math.round(panY)}px)`;

    const pct = Math.round(scale * 100);
    if (zoomBtn) zoomBtn.textContent = `${pct}%`;
    if (dimsEl) {
      dimsEl.textContent =
        currentKind === 'svg'
          ? `Mermaid SVG · ${pct}% · 滚轮缩放 / 空白处拖动 / 文字可选中复制`
          : `${baseW} × ${baseH} · 滚轮缩放 / 拖动平移`;
    }
  };

  const computeAutoFitScale = () => {
    const padX = currentKind === 'svg' ? 200 : 144;
    const padY = currentKind === 'svg' ? 180 : 128;
    const availW = Math.max(240, window.innerWidth - padX);
    const availH = Math.max(200, window.innerHeight - padY);
    const fit = Math.min(availW / baseW, availH / baseH);
    return clampScale(Math.floor(fit / ZOOM_STEP) * ZOOM_STEP || ZOOM_STEP);
  };

  const computeDefaultScale = () => {
    const autoFit = computeAutoFitScale();
    if (currentKind === 'svg') {
      return clampScale(Math.min(autoFit, 1.6));
    }
    return autoFit >= 1 ? 1 : autoFit;
  };

  const resetView = () => {
    scale = defaultScale;
    panX = 0;
    panY = 0;
    renderTransform();
  };

  // 仅依据当前 scale 是否等于 100% 决定切换目标（刻意忽略 panX/panY，防止拖动后点击卡死在 100%）
  const toggle100AndAuto = () => {
    if (!baseW || !baseH) return;
    const autoScale = computeAutoFitScale();
    const at100 = Math.abs(scale - 1) < 0.001;
    scale = at100 ? autoScale : 1;
    panX = 0;
    panY = 0;
    renderTransform();
  };

  const zoomBy = (delta: number, pivotClientX?: number, pivotClientY?: number) => {
    if (!baseW || !baseH) return;
    const prevScale = scale;
    const nextStep = Math.round((scale + delta) / ZOOM_STEP) * ZOOM_STEP;
    const nextScale = clampScale(nextStep);
    if (nextScale === prevScale) return;

    if (typeof pivotClientX === 'number' && typeof pivotClientY === 'number') {
      const rect = stage.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = pivotClientX - cx - panX;
      const dy = pivotClientY - cy - panY;
      const ratio = nextScale / prevScale;
      panX -= dx * (ratio - 1);
      panY -= dy * (ratio - 1);
    }

    scale = nextScale;
    renderTransform();
  };

  const showIndex = (idx: number) => {
    if (!gallery.length) return;
    currentIdx = (idx + gallery.length) % gallery.length;
    panX = 0;
    panY = 0;

    const item = gallery[currentIdx];
    currentKind = item.kind;
    if (counterEl) counterEl.textContent = `${currentIdx + 1} / ${gallery.length}`;

    const single = gallery.length <= 1;
    if (prevBtn) prevBtn.hidden = single;
    if (nextBtn) nextBtn.hidden = single;

    if (item.kind === 'svg') {
      imgEl.hidden = true;
      svgCard.hidden = false;

      const svgNode = item.el as SVGSVGElement;
      const { w, h } = getSvgNaturalSize(svgNode);
      baseW = w;
      baseH = h;

      // Rename Mermaid's scoped `#id` rather than stripping it so embedded SVG styles stay intact
      const origId = svgNode.getAttribute('id') || '';
      const lbId = origId ? `${origId}-lb` : `mermaid-lb-${Date.now()}`;
      svgCard.innerHTML = origId ? svgNode.outerHTML.replaceAll(origId, lbId) : svgNode.outerHTML;
      const clone = svgCard.querySelector('svg');
      if (clone) {
        clone.style.maxWidth = 'none';
        clone.style.maxHeight = 'none';
        clone.style.display = 'block';
      }

      if (captionEl) captionEl.textContent = 'Mermaid 图表';
      defaultScale = computeDefaultScale();
      resetView();
    } else {
      svgCard.hidden = true;
      svgCard.innerHTML = '';
      imgEl.hidden = false;
      imgEl.style.width = '';
      imgEl.style.height = '';

      const target = item.el as HTMLImageElement;
      imgEl.src = target.currentSrc || target.getAttribute('src') || '';
      imgEl.alt = target.getAttribute('alt') || '';
      if (captionEl) captionEl.textContent = imgEl.alt;
      if (dimsEl) dimsEl.textContent = '';

      const onLoaded = () => {
        baseW = imgEl.naturalWidth || 1;
        baseH = imgEl.naturalHeight || 1;
        defaultScale = computeDefaultScale();
        resetView();
      };
      if (imgEl.complete && imgEl.naturalWidth) onLoaded();
      else imgEl.onload = onLoaded;
    }
  };

  const openAt = (idx: number) => {
    gallery = getGalleryItems();
    if (!gallery.length) return;
    overlay.hidden = false;
    requestAnimationFrame(() => overlay.classList.add('open'));
    showIndex(idx);
  };

  const close = () => {
    overlay.classList.remove('open', 'is-dragging');
    overlay.hidden = true;
    isDragging = false;
    svgCard.innerHTML = '';
  };

  const isSvgTextTarget = (target: EventTarget | null): boolean => {
    if (currentKind !== 'svg' || !(target instanceof Element)) return false;
    return Boolean(
      target.closest('text, tspan, foreignObject, .nodeLabel, .edgeLabel, .messageText')
    );
  };

  // Trigger on prose images or rendered Mermaid diagram body (header copy/fold stays excluded)
  document.addEventListener('click', (e) => {
    const target = e.target as Element | null;
    if (!target) return;

    const mermaidWrap = target.closest('.prose .mermaid-svg-wrap');
    if (mermaidWrap) {
      const svg = mermaidWrap.querySelector('svg');
      if (!svg) return;
      const list = getGalleryItems();
      const idx = list.findIndex((it) => it.kind === 'svg' && it.el === svg);
      if (idx >= 0) {
        e.preventDefault();
        openAt(idx);
      }
      return;
    }

    const clickedImg = target.closest('.prose img');
    if (!clickedImg) return;
    const list = getGalleryItems();
    const idx = list.findIndex((it) => it.kind === 'img' && it.el === clickedImg);
    if (idx >= 0) {
      e.preventDefault();
      openAt(idx);
    }
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isSvgTextTarget(e.target)) return;
    isDragging = true;
    didDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOriginPanX = panX;
    dragOriginPanY = panY;
    overlay.classList.add('is-dragging');
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag = true;
    panX = dragOriginPanX + dx;
    panY = dragOriginPanY + dy;
    renderTransform();
  });

  const endDrag = (e: PointerEvent) => {
    if (!isDragging) return;
    isDragging = false;
    overlay.classList.remove('is-dragging');
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture already released
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('dblclick', (e) => {
    if (isSvgTextTarget(e.target)) return;
    e.stopPropagation();
    toggle100AndAuto();
  });

  canvas.addEventListener('click', (e) => e.stopPropagation());

  stage.addEventListener('click', (e) => {
    if (e.target === stage && !didDrag) close();
    didDrag = false;
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  prevBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    showIndex(currentIdx - 1);
  });
  nextBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    showIndex(currentIdx + 1);
  });
  closeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
  });
  zoomInBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    zoomBy(ZOOM_STEP);
  });
  zoomOutBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    zoomBy(-ZOOM_STEP);
  });
  zoomBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle100AndAuto();
  });

  overlay.addEventListener(
    'wheel',
    (e) => {
      if (overlay.hidden) return;
      e.preventDefault();
      if (Math.abs(e.deltaY) < 1) return;
      zoomBy(e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP, e.clientX, e.clientY);
    },
    { passive: false }
  );

  overlay.addEventListener(
    'touchmove',
    (e) => {
      if (!overlay.hidden) e.preventDefault();
    },
    { passive: false }
  );

  document.addEventListener('keydown', (e) => {
    if (overlay.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      showIndex(currentIdx - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      showIndex(currentIdx + 1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomBy(ZOOM_STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomBy(-ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      toggle100AndAuto();
    }
  });
}
