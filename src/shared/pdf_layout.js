'use strict';

/**
 * FolioPrism（棱阅）—— PDF 版面结构化重构模块（Node 与浏览器共享 UMD）
 *
 * 将 PDF.js `page.getTextContent().items` + `page.getViewport({ scale: 1 })`
 * 重构为符合多栏阅读顺序的 `{ page, blocks: [{ id, kind, text }] }`，
 * 供流式阅读器逐页/逐段翻译与 TTS 朗读使用，不再依赖后端 `pdf2zh` / PyMuPDF。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FolioPdfLayout = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
  const SENTENCE_END_RE = /[.!?。！？:：\u201d\u2019"'）\]]$/;
  const BULLET_RE = /^(?:[•▪◦●‣]|-\s+)/;

  function isAsciiAlpha(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
  }

  /** 将多行文本拼成段落：处理英文行尾连字符断词与中日韩无空格拼接 */
  function joinLines(parts) {
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const s = String(parts[i] || '').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (!out) {
        out = s;
        continue;
      }
      if (
        out.length >= 2 &&
        out[out.length - 1] === '-' &&
        isAsciiAlpha(out[out.length - 2]) &&
        isAsciiAlpha(s[0])
      ) {
        out = out.slice(0, -1) + s;
      } else if (CJK_CHAR_RE.test(out[out.length - 1]) || CJK_CHAR_RE.test(s[0])) {
        out += s;
      } else {
        out += ' ' + s;
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  /** 2D 仿射矩阵乘法（6 元组 [a, b, c, d, e, f]） */
  function multiplyTransform(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ];
  }

  /** 递归 X-Y Cut 排序：保证多栏学术论文按自上而下、分栏先后顺序阅读 */
  function xySort(items, minGapY, minGapX) {
    if (!items || items.length <= 1) return items ? items.slice() : [];

    const byY = items
      .slice()
      .sort((a, b) => Math.round(a.y0 * 10) - Math.round(b.y0 * 10) || Math.round(a.x0 * 10) - Math.round(b.x0 * 10));
    const yGroups = [];
    let cur = [byY[0]];
    let maxY1 = byY[0].y1;
    for (let i = 1; i < byY.length; i++) {
      const it = byY[i];
      if (it.y0 - maxY1 >= minGapY) {
        yGroups.push(cur);
        cur = [it];
        maxY1 = it.y1;
      } else {
        cur.push(it);
        if (it.y1 > maxY1) maxY1 = it.y1;
      }
    }
    yGroups.push(cur);
    if (yGroups.length >= 2) {
      const out = [];
      for (const g of yGroups) {
        const sorted = xySort(g, minGapY, minGapX);
        for (const x of sorted) out.push(x);
      }
      return out;
    }

    const byX = items
      .slice()
      .sort((a, b) => Math.round(a.x0 * 10) - Math.round(b.x0 * 10) || Math.round(a.y0 * 10) - Math.round(b.y0 * 10));
    const xGroups = [];
    cur = [byX[0]];
    let maxX1 = byX[0].x1;
    for (let i = 1; i < byX.length; i++) {
      const it = byX[i];
      if (it.x0 - maxX1 >= minGapX) {
        xGroups.push(cur);
        cur = [it];
        maxX1 = it.x1;
      } else {
        cur.push(it);
        if (it.x1 > maxX1) maxX1 = it.x1;
      }
    }
    xGroups.push(cur);
    if (xGroups.length >= 2) {
      const out = [];
      for (const g of xGroups) {
        const sorted = xySort(g, minGapY, minGapX);
        for (const x of sorted) out.push(x);
      }
      return out;
    }

    return byY;
  }

  function joinLineRuns(runs) {
    let text = '';
    let maxSize = 0;
    const fontCounts = Object.create(null);
    let dominantFont = '';
    let dominantLen = -1;

    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const s = r.str;
      if (r.size > maxSize) maxSize = r.size;
      if (r.fontName) {
        fontCounts[r.fontName] = (fontCounts[r.fontName] || 0) + s.trim().length;
        if (fontCounts[r.fontName] > dominantLen) {
          dominantLen = fontCounts[r.fontName];
          dominantFont = r.fontName;
        }
      }
      if (!text) {
        text = s;
        continue;
      }
      const prev = runs[i - 1];
      const gap = r.x0 - prev.x1;
      const refSize = Math.max(r.size, prev.size, 1);
      const prevLast = text[text.length - 1];
      const curFirst = s[0];
      const hasSpace = /\s/.test(prevLast) || /\s/.test(curFirst);
      const hasCjk = CJK_CHAR_RE.test(prevLast) || CJK_CHAR_RE.test(curFirst);
      if (!hasSpace && !hasCjk && gap > refSize * 0.16) {
        text += ' ' + s;
      } else {
        text += s;
      }
    }

    return {
      text: text.replace(/\s+/g, ' ').trim(),
      size: maxSize,
      dominantFont,
    };
  }

  function buildLineSegment(runs) {
    const joined = joinLineRuns(runs);
    if (!joined.text) return null;
    let x0 = runs[0].x0;
    let y0 = runs[0].y0;
    let x1 = runs[0].x1;
    let y1 = runs[0].y1;
    for (let i = 1; i < runs.length; i++) {
      const r = runs[i];
      if (r.x0 < x0) x0 = r.x0;
      if (r.y0 < y0) y0 = r.y0;
      if (r.x1 > x1) x1 = r.x1;
      if (r.y1 > y1) y1 = r.y1;
    }
    return {
      x0,
      y0,
      x1,
      y1,
      size: joined.size,
      dominantFont: joined.dominantFont,
      text: joined.text,
    };
  }

  function isDropCapRun(run, medianSize) {
    const t = run.str.trim();
    return t.length === 1 && t >= 'A' && t <= 'Z' && run.size >= medianSize * 1.5;
  }

  /**
   * 将 PDF.js 单页文本项重构为结构化段落列表。
   * @param {Array<object>} items - page.getTextContent().items
   * @param {object} [viewport] - page.getViewport({ scale: 1 })
   * @param {number} [pageNum] - 1-based 页码
   * @returns {{ page: number, blocks: Array<{ id: string, kind: 'heading'|'paragraph', text: string }> }}
   */
  function extractPageBlocks(items, viewport, pageNum) {
    const pNum = Number.isFinite(Number(pageNum)) && Number(pageNum) >= 1 ? Math.floor(Number(pageNum)) : 1;
    const list = Array.isArray(items) ? items : [];
    const pageH = viewport && Number(viewport.height) > 0 ? Number(viewport.height) : 800;
    const vpTransform =
      viewport && Array.isArray(viewport.transform) && viewport.transform.length >= 6
        ? viewport.transform
        : [1, 0, 0, -1, 0, pageH];

    const runs = [];
    const sizes = [];

    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
      const t = Array.isArray(it.transform) && it.transform.length >= 6 ? it.transform : [10, 0, 0, 10, 0, 0];
      const m = multiplyTransform(vpTransform, t);
      const fontSize = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || Math.abs(Number(it.height) || 0) || 10;
      const width =
        Number(it.width) > 0
          ? Number(it.width)
          : fontSize * it.str.length * 0.5;
      const x0 = m[4];
      const x1 = x0 + width;
      const y0 = m[5] - fontSize * 0.85;
      const y1 = m[5] + fontSize * 0.2;
      const cy = (y0 + y1) * 0.5;

      runs.push({
        str: it.str,
        x0,
        y0,
        x1,
        y1,
        cy,
        size: fontSize,
        fontName: String(it.fontName || ''),
      });
      sizes.push(fontSize);
    }

    if (!runs.length) {
      return { page: pNum, blocks: [] };
    }

    sizes.sort((a, b) => a - b);
    const medianSize = sizes[Math.floor(sizes.length / 2)] || 10;

    // 分离超大首字下沉单字母，避免与旁边第二行正文在行级拼接
    const dropCapLines = [];
    const normalRuns = [];
    for (const r of runs) {
      if (isDropCapRun(r, medianSize)) {
        const seg = buildLineSegment([r]);
        if (seg) dropCapLines.push(seg);
      } else {
        normalRuns.push(r);
      }
    }

    // 1) 将水平同行且同一栏的 run 聚合成行段（绝不跨越栏间距合并）
    normalRuns.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
    const yBands = [];
    for (const r of normalRuns) {
      const lastBand = yBands[yBands.length - 1];
      if (lastBand && Math.abs(r.cy - lastBand.cy) <= Math.max(r.size, lastBand.maxSize) * 0.45) {
        const n = lastBand.runs.length;
        lastBand.cy = (lastBand.cy * n + r.cy) / (n + 1);
        if (r.size > lastBand.maxSize) lastBand.maxSize = r.size;
        lastBand.runs.push(r);
      } else {
        yBands.push({ cy: r.cy, maxSize: r.size, runs: [r] });
      }
    }

    const lineSegments = dropCapLines.slice();
    for (const band of yBands) {
      const row = band.runs.slice().sort((a, b) => a.x0 - b.x0);
      let segRuns = [row[0]];
      let segMaxX1 = row[0].x1;
      for (let i = 1; i < row.length; i++) {
        const prev = row[i - 1];
        const cur = row[i];
        const gap = cur.x0 - segMaxX1;
        const colThreshold = Math.max(Math.max(cur.size, prev.size) * 0.95, 8.5);
        if (gap > colThreshold) {
          const built = buildLineSegment(segRuns);
          if (built) lineSegments.push(built);
          segRuns = [cur];
          segMaxX1 = cur.x1;
        } else {
          segRuns.push(cur);
          if (cur.x1 > segMaxX1) segMaxX1 = cur.x1;
        }
      }
      const built = buildLineSegment(segRuns);
      if (built) lineSegments.push(built);
    }

    // 2) 在同栏内把纵向紧邻的行段聚合成块（不跨栏合并）
    lineSegments.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const openBlocks = [];
    const itemsOut = [];

    const flushBlock = (blk) => {
      const lines = blk.lines;
      if (!lines.length) return;
      const joined = joinLines(lines.map((l) => l.text));
      if (!joined) return;
      let x0 = lines[0].x0;
      let y0 = lines[0].y0;
      let x1 = lines[0].x1;
      let y1 = lines[0].y1;
      let sizeSum = 0;
      const fontWeights = Object.create(null);
      let dominantFont = '';
      let dominantWeight = -1;
      for (const l of lines) {
        if (l.x0 < x0) x0 = l.x0;
        if (l.y0 < y0) y0 = l.y0;
        if (l.x1 > x1) x1 = l.x1;
        if (l.y1 > y1) y1 = l.y1;
        sizeSum += l.size;
        if (l.dominantFont) {
          fontWeights[l.dominantFont] = (fontWeights[l.dominantFont] || 0) + l.text.length;
          if (fontWeights[l.dominantFont] > dominantWeight) {
            dominantWeight = fontWeights[l.dominantFont];
            dominantFont = l.dominantFont;
          }
        }
      }
      const cy = (y0 + y1) * 0.5;
      if (joined.length <= 2 && !CJK_CHAR_RE.test(joined) && (cy < pageH * 0.03 || cy > pageH * 0.97)) {
        return;
      }
      itemsOut.push({
        x0,
        y0,
        x1,
        y1,
        size: sizeSum / lines.length,
        dominantFont,
        lineCount: lines.length,
        text: joined,
      });
    };

    for (const ln of lineSegments) {
      const lnIsDropCap = ln.text.length === 1 && ln.text >= 'A' && ln.text <= 'Z' && ln.size >= medianSize * 1.5;
      let bestIdx = -1;
      let bestDist = 1e9;

      if (!lnIsDropCap) {
        for (let i = openBlocks.length - 1; i >= 0; i--) {
          const blk = openBlocks[i];
          if (blk.isDropCap) continue;
          const prev = blk.lines[blk.lines.length - 1];
          const gap = ln.y0 - prev.y1;
          if (gap > medianSize * 0.65) continue;
          const prevH = Math.max(1, prev.y1 - prev.y0);
          const lineH = Math.max(1, ln.y1 - ln.y0);
          if (gap < -medianSize * 0.3 || gap > Math.max(prevH, lineH) * 0.45) continue;

          const overlapX = Math.min(blk.maxX1, ln.x1) - Math.max(blk.minX0, ln.x0);
          const minW = Math.max(1, Math.min(blk.maxX1 - blk.minX0, ln.x1 - ln.x0));
          const sameCol = Math.abs(ln.x0 - blk.minX0) <= medianSize * 2.5 || overlapX / minW > 0.5;
          if (!sameCol) continue;

          const sizeDiff = Math.abs(ln.size - prev.size);
          const fontHeadingBreak =
            sizeDiff >= medianSize * 0.07 &&
            prev.dominantFont &&
            ln.dominantFont &&
            prev.dominantFont !== ln.dominantFont;
          if (sizeDiff >= medianSize * 0.15 || fontHeadingBreak) continue;

          const indented =
            ln.x0 - blk.minX0 > medianSize * 0.8 && SENTENCE_END_RE.test(prev.text.trimEnd());
          const isBullet = BULLET_RE.test(ln.text.trimStart());
          if (indented || isBullet) continue;

          if (Math.abs(gap) < bestDist) {
            bestDist = Math.abs(gap);
            bestIdx = i;
          }
        }
      }

      if (bestIdx >= 0) {
        const blk = openBlocks[bestIdx];
        blk.lines.push(ln);
        if (ln.x0 < blk.minX0) blk.minX0 = ln.x0;
        if (ln.x1 > blk.maxX1) blk.maxX1 = ln.x1;
      } else {
        openBlocks.push({
          isDropCap: lnIsDropCap,
          minX0: ln.x0,
          maxX1: ln.x1,
          lines: [ln],
        });
      }
    }

    for (const blk of openBlocks) {
      flushBlock(blk);
    }

    // 3) 合并学术期刊首字下沉（如大号 "E" + "ugene Wigner..." -> "Eugene Wigner..."）
    const dropped = new Set();
    for (let i = 0; i < itemsOut.length; i++) {
      const cap = itemsOut[i];
      const t = cap.text.trim();
      if (t.length === 1 && t >= 'A' && t <= 'Z' && cap.size >= medianSize * 1.5) {
        let bestJ = -1;
        let bestDx = 1e9;
        for (let j = 0; j < itemsOut.length; j++) {
          if (j === i || dropped.has(j) || !itemsOut[j].text) continue;
          const other = itemsOut[j];
          const ch0 = other.text[0];
          if (!(ch0 >= 'a' && ch0 <= 'z')) continue;
          const vOverlap = Math.min(cap.y1, other.y1) - Math.max(cap.y0, other.y0);
          if (vOverlap <= 0 && Math.abs(other.y0 - cap.y0) > medianSize * 1.5) continue;
          const dx = other.x0 - cap.x1;
          if (dx >= -medianSize * 0.5 && dx <= medianSize * 2.5 && dx < bestDx) {
            bestDx = dx;
            bestJ = j;
          }
        }
        if (bestJ >= 0) {
          const target = itemsOut[bestJ];
          target.text = t + target.text;
          if (cap.x0 < target.x0) target.x0 = cap.x0;
          if (cap.y0 < target.y0) target.y0 = cap.y0;
          dropped.add(i);
        }
      }
    }

    const filtered = itemsOut.filter((_, idx) => !dropped.has(idx));

    // 4) 递归 X-Y Cut 排序
    const sorted = xySort(filtered, Math.max(6, medianSize * 0.85), Math.max(5, medianSize * 0.55));

    // 5) 排序后同栏未结束段落续接合并（含首字下沉导致首两行与后续行微调间距的情况）
    const merged = [];
    for (const it of sorted) {
      if (merged.length) {
        const prev = merged[merged.length - 1];
        const overlapX = Math.min(prev.x1, it.x1) - Math.max(prev.x0, it.x0);
        const minW = Math.max(1, Math.min(prev.x1 - prev.x0, it.x1 - it.x0));
        const sameCol = Math.abs(it.x0 - prev.x0) <= medianSize * 2.5 || overlapX / minW > 0.5;
        const sameSize = Math.abs(it.size - prev.size) <= medianSize * 0.25;
        const gap = it.y0 - prev.y1;
        const prevTrim = prev.text.trimEnd();
        const prevOpen = !SENTENCE_END_RE.test(prevTrim) || prevTrim.endsWith('-');
        const prevNotHeading = prev.size < medianSize * 1.25;
        const prevIsSubheading =
          prev.lineCount <= 2 &&
          prev.text.length < 120 &&
          prev.size - it.size >= medianSize * 0.07 &&
          Boolean(prev.dominantFont && it.dominantFont && prev.dominantFont !== it.dominantFont);
        const notBullet = !BULLET_RE.test(it.text.trimStart());
        if (
          sameCol &&
          sameSize &&
          gap >= -medianSize * 0.3 &&
          gap <= medianSize * 1.5 &&
          prevOpen &&
          prevNotHeading &&
          !prevIsSubheading &&
          notBullet
        ) {
          prev.text = joinLines([prev.text, it.text]);
          if (it.x0 < prev.x0) prev.x0 = it.x0;
          if (it.x1 > prev.x1) prev.x1 = it.x1;
          if (it.y1 > prev.y1) prev.y1 = it.y1;
          continue;
        }
      }
      merged.push(it);
    }

    const blocks = [];
    for (const it of merged) {
      const txt = it.text.trim();
      if (!txt) continue;
      const kind = it.size >= medianSize * 1.25 && txt.length < 180 ? 'heading' : 'paragraph';
      blocks.push({
        id: 'p' + pNum + '-b' + blocks.length,
        kind,
        text: txt,
      });
    }

    return { page: pNum, blocks };
  }

  return {
    joinLines,
    xySort,
    extractPageBlocks,
  };
});
