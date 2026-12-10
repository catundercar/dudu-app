// GENERATED from shared/domain/ui.js@007c7caf3cab — DO NOT EDIT DIRECTLY
// Pure cross-mod UI layout helpers: bounded hover tooltips, window control descriptors, and keycap formatting.

import { TOOLTIP_SCALE } from '../tokens/scales.js';

export const TOOLTIP_MAX_WIDTH = TOOLTIP_SCALE.maxWidth;
export const TOOLTIP_MIN_WIDTH = TOOLTIP_SCALE.minWidth;
export const TOOLTIP_MAX_LINES = TOOLTIP_SCALE.maxLines;
export const TOOLTIP_FONT_SIZE = TOOLTIP_SCALE.fontSize;
export const TOOLTIP_LINE_HEIGHT = TOOLTIP_SCALE.lineHeight;
export const TOOLTIP_PAD_X = TOOLTIP_SCALE.padX;
export const TOOLTIP_PAD_Y = TOOLTIP_SCALE.padY;
export const TOOLTIP_MARGIN = TOOLTIP_SCALE.margin;
export const TOOLTIP_GAP = TOOLTIP_SCALE.gap;

function isWideCodePoint(code) {
  return code > 0xFFFF
    || (code >= 0x1100 && code <= 0x115F)
    || (code >= 0x2E80 && code <= 0xA4CF)
    || (code >= 0xAC00 && code <= 0xD7A3)
    || (code >= 0xF900 && code <= 0xFAFF)
    || (code >= 0xFE10 && code <= 0xFE19)
    || (code >= 0xFE30 && code <= 0xFE6F)
    || (code >= 0xFF00 && code <= 0xFF60)
    || (code >= 0xFFE0 && code <= 0xFFE6);
}

export function charEmWidth(ch) {
  const code = ch.codePointAt(0) || 0;
  if (isWideCodePoint(code)) return 1.0;
  if (' ilI1.,:;\'!|()[]/-·tfjr'.includes(ch)) return 0.38;
  if ('WMmw@%#GOQ'.includes(ch)) return 0.78;
  return 0.58;
}

export function measureEm(str) {
  let w = 0;
  for (const ch of str) w += charEmWidth(ch);
  return w;
}

function isBreakAfter(ch) {
  const code = ch.codePointAt(0) || 0;
  return ch === ' ' || ch === '\t' || isWideCodePoint(code)
    || '/-·,;。，、：；）】」'.includes(ch);
}

export function tooltipMaxWidth({
  panelWidth: panelW = 0,
  viewWidth = 0,
  maxWidth = TOOLTIP_MAX_WIDTH,
  margin = TOOLTIP_MARGIN,
} = {}) {
  const base = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : TOOLTIP_MAX_WIDTH;
  let cap = Math.max(80, Math.min(TOOLTIP_MAX_WIDTH, base));
  if (Number.isFinite(panelW) && panelW > 0) {
    cap = Math.min(cap, Math.max(80, Math.floor(panelW - margin * 2)));
  }
  if (Number.isFinite(viewWidth) && viewWidth > 0) {
    cap = Math.min(cap, Math.max(80, Math.floor(viewWidth - margin * 2)));
  }
  return Math.round(cap);
}

export function wrapTooltipText(text, maxWidthPx, {
  maxLines = TOOLTIP_MAX_LINES,
  fontSize = TOOLTIP_FONT_SIZE,
  padX = TOOLTIP_PAD_X,
} = {}) {
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return { lines: [], text: '', truncated: false, longestEm: 0 };
  const innerW = Math.max(40, (Number.isFinite(maxWidthPx) && maxWidthPx > 0 ? maxWidthPx : TOOLTIP_MAX_WIDTH) - padX);
  const budgetEm = Math.max(4, innerW / fontSize);
  const limit = Math.max(1, Math.floor(maxLines || TOOLTIP_MAX_LINES));
  const rawLines = [];
  for (const para of clean.split('\n')) {
    const trimmed = para.replace(/\s+$/g, '');
    if (!trimmed) {
      if (rawLines.length && rawLines[rawLines.length - 1] !== '') rawLines.push('');
      continue;
    }
    const chars = Array.from(trimmed);
    let buf = [];
    let w = 0;
    let lastBreakIdx = -1;
    let lastBreakW = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (!buf.length && (ch === ' ' || ch === '\t')) continue;
      const cw = charEmWidth(ch);
      if (buf.length > 0 && w + cw > budgetEm) {
        if (lastBreakIdx > 0 && lastBreakW >= budgetEm * 0.35) {
          const head = buf.slice(0, lastBreakIdx).join('').replace(/\s+$/g, '');
          const tail = buf.slice(lastBreakIdx);
          while (tail.length && (tail[0] === ' ' || tail[0] === '\t')) tail.shift();
          rawLines.push(head);
          buf = tail;
          w = measureEm(buf.join(''));
          lastBreakIdx = -1;
          lastBreakW = 0;
          for (let j = 0; j < buf.length; j++) {
            if (isBreakAfter(buf[j])) {
              lastBreakIdx = j + 1;
              lastBreakW = measureEm(buf.slice(0, j + 1).join(''));
            }
          }
          if (buf.length > 0 && w + cw > budgetEm) {
            rawLines.push(buf.join('').replace(/\s+$/g, ''));
            buf = [];
            w = 0;
            lastBreakIdx = -1;
            lastBreakW = 0;
          }
        } else {
          rawLines.push(buf.join('').replace(/\s+$/g, ''));
          buf = [];
          w = 0;
          lastBreakIdx = -1;
          lastBreakW = 0;
        }
        if (!buf.length && (ch === ' ' || ch === '\t')) continue;
      }
      buf.push(ch);
      w += cw;
      if (isBreakAfter(ch)) {
        lastBreakIdx = buf.length;
        lastBreakW = w;
      }
    }
    if (buf.length) rawLines.push(buf.join('').replace(/\s+$/g, ''));
  }
  while (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  let truncated = false;
  let lines = rawLines;
  if (rawLines.length > limit) {
    truncated = true;
    lines = rawLines.slice(0, limit);
    const ellBudget = Math.max(2, budgetEm - 1.0);
    const chars = Array.from(lines[limit - 1]);
    while (chars.length > 0 && measureEm(chars.join('')) > ellBudget) chars.pop();
    lines[limit - 1] = `${chars.join('').replace(/\s+$/g, '')}…`;
  }
  const longestEm = lines.reduce((m, l) => Math.max(m, measureEm(l)), 0);
  return { lines, text: lines.join('\n'), truncated, longestEm };
}

export function clampTooltipRect(triggerRect, cardSize, boundsRect, {
  placement = 'above-left',
  gap = TOOLTIP_GAP,
  margin = TOOLTIP_MARGIN,
} = {}) {
  const wantBelow = String(placement || '').startsWith('below');
  const wantRight = String(placement || '').endsWith('right');
  const minX = boundsRect.x + margin;
  const maxX = Math.max(minX, boundsRect.x + boundsRect.w - cardSize.w - margin);
  const minY = boundsRect.y + margin;
  const maxY = Math.max(minY, boundsRect.y + boundsRect.h - cardSize.h - margin);
  const yAbove = triggerRect.y - gap - cardSize.h;
  const yBelow = triggerRect.y + triggerRect.h + gap;
  const fitsAbove = yAbove >= minY;
  const fitsBelow = yBelow <= maxY;
  const roomAbove = triggerRect.y - gap - minY;
  const roomBelow = (boundsRect.y + boundsRect.h - margin) - (triggerRect.y + triggerRect.h + gap);
  let vert = wantBelow ? 'below' : 'above';
  if (vert === 'above' && !fitsAbove && (fitsBelow || roomBelow > roomAbove)) vert = 'below';
  else if (vert === 'below' && !fitsBelow && (fitsAbove || roomAbove > roomBelow)) vert = 'above';
  const rawY = vert === 'below' ? yBelow : yAbove;
  const rawX = wantRight ? triggerRect.x + triggerRect.w - cardSize.w : triggerRect.x;
  const x = Math.round(Math.max(minX, Math.min(maxX, rawX)));
  const y = Math.round(Math.max(minY, Math.min(maxY, rawY)));
  return { x, y, w: cardSize.w, h: cardSize.h, placement: `${vert}-${wantRight ? 'right' : 'left'}` };
}

export function tooltipLayout(text, opts = {}) {
  const fontSize = opts.fontSize || TOOLTIP_FONT_SIZE;
  const lineHeight = opts.lineHeight || TOOLTIP_LINE_HEIGHT;
  const padX = opts.padX ?? TOOLTIP_PAD_X;
  const padY = opts.padY ?? TOOLTIP_PAD_Y;
  const maxLines = opts.maxLines || TOOLTIP_MAX_LINES;
  const gap = opts.gap ?? TOOLTIP_GAP;
  const margin = opts.margin ?? TOOLTIP_MARGIN;
  const maxWidth = tooltipMaxWidth(opts);
  const wrapped = wrapTooltipText(text, maxWidth, { maxLines, fontSize, padX });
  if (!wrapped.lines.length) return null;
  const width = Math.min(maxWidth, Math.max(TOOLTIP_MIN_WIDTH, Math.ceil(wrapped.longestEm * fontSize + padX + 10)));
  const height = Math.ceil(wrapped.lines.length * lineHeight + padY);
  const maxHeight = Math.ceil(maxLines * lineHeight + padY + 4);
  const placement = opts.placement || 'above-left';
  let anchor = 'bottom_left';
  let pos = { left: 0, top: -gap };
  if (placement === 'above-right') { anchor = 'bottom_right'; pos = { right: 0, top: -gap }; }
  else if (placement === 'below-left') { anchor = 'top_left'; pos = { left: 0, bottom: -gap }; }
  else if (placement === 'below-right') { anchor = 'top_right'; pos = { right: 0, bottom: -gap }; }
  const rect = opts.triggerRect && opts.boundsRect
    ? clampTooltipRect(opts.triggerRect, { w: width, h: height }, opts.boundsRect, { placement, gap, margin })
    : null;
  return {
    lines: wrapped.lines,
    text: wrapped.text,
    truncated: wrapped.truncated,
    width,
    maxWidth,
    height,
    maxHeight,
    fontSize,
    lineHeight,
    placement: rect ? rect.placement : placement,
    anchor,
    pos,
    rect,
  };
}

export function windowControlButtons(win, { overlay = false } = {}) {
  if (overlay || win?.buttons !== true) return [];
  const isWindows = win.platform === 'windows';
  const maximized = win.maximized === true;
  return [
    {
      id: 'win-minimize',
      command: 'window.minimize',
      icon: isWindows ? 'mods/tabs/win-min.svg' : null,
      glyph: isWindows ? '' : '−',
      iconSize: 16,
      danger: false,
      labelKey: 'windowMinimize',
    },
    {
      id: 'win-maximize',
      command: 'window.maximize',
      icon: isWindows ? (maximized ? 'mods/tabs/win-restore.svg' : 'mods/tabs/win-max.svg') : null,
      glyph: isWindows ? '' : '□',
      iconSize: 16,
      danger: false,
      labelKey: maximized ? 'windowRestore' : 'windowMaximize',
    },
    {
      id: 'win-close',
      command: 'window.close',
      icon: isWindows ? 'mods/tabs/win-close.svg' : 'mods/pane/close.svg',
      glyph: '',
      iconSize: isWindows ? 16 : 13,
      danger: true,
      labelKey: 'windowClose',
    },
  ];
}

/**
 * Format a Herdr keystroke (`"cmd-shift-e"`, `"ctrl-shift-e"`) into a compact keycap label
 * (`"⇧⌘E"`, `"Ctrl+Shift+E"`).
 *
 * @param {string | null | undefined} stroke
 * @param {string} [platform='macos']
 * @returns {string}
 */
export function formatShortcut(stroke, platform = 'macos') {
  const raw = typeof stroke === 'string' ? stroke.trim() : '';
  if (!raw) return '';
  const mac = platform === 'macos';
  const names = mac
    ? { ctrl: '⌃', alt: '⌥', shift: '⇧', cmd: '⌘', fn: 'fn' }
    : { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', cmd: 'Super', fn: 'Fn' };
  const alias = { secondary: mac ? 'cmd' : 'ctrl', super: 'cmd', win: 'cmd', option: 'alt' };
  return raw.split(/\s+/).map(chord => {
    const parts = chord.split('-');
    let key = parts.pop();
    if (key === '') { key = '-'; parts.pop(); }
    if (!key) return '';
    const held = new Set(parts.map(m => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add('shift');
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter(m => held.has(m)).map(m => names[m]), label].join(mac ? '' : '+');
  }).filter(Boolean).join(' ');
}
