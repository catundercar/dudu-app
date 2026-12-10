// GENERATED from shared/tokens/surfaces.js@edd0229ec0fe — DO NOT EDIT DIRECTLY
// Pure Design Token surface derivation rules (zero hardcoded palettes, zero host APIs).
// Works with any theme object supplying foreground / background / surface / accent / border hex colors.

/**
 * Apply opacity to a hex color (`#rgb`, `#rrggbb`, `#rrggbbaa`) while preserving
 * any existing alpha channel rather than stacking opacity on child text.
 * Non-hex strings are returned unchanged.
 *
 * @param {string} color
 * @param {number} opacity
 * @returns {string}
 */
export function withAlpha(color, opacity) {
  if (typeof color !== 'string' || !color.startsWith('#')) return color;
  const hex = color.slice(1);
  const rgb = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(rgb)) return color;
  const baseAlpha = hex.length === 8 ? parseInt(hex.slice(6), 16) : 255;
  const nextAlpha = Math.max(0, Math.min(255, Math.round(baseAlpha * opacity)));
  return `#${rgb}${nextAlpha.toString(16).padStart(2, '0')}`;
}

/**
 * WCAG 2.x relative luminance in [0, 1] for `#rgb`, `#rrggbb`, or `#rrggbbaa`.
 *
 * @param {string} color
 * @returns {number}
 */
export function relativeLuminance(color) {
  if (typeof color !== 'string' || !color.startsWith('#')) return 0;
  const hex = color.slice(1);
  const rgb = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(rgb)) return 0;
  const weights = [0.2126, 0.7152, 0.0722];
  return [0, 2, 4].reduce((n, offset, i) => {
    const c = parseInt(rgb.slice(offset, offset + 2), 16) / 255;
    return n + (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * weights[i];
  }, 0);
}

/**
 * Infer whether a theme is dark from its foreground/background luminance
 * (or from a named theme string where `'paper'` is light).
 *
 * @param {string | { foreground?: string, background?: string }} theme
 * @returns {boolean}
 */
export function isDarkTheme(theme) {
  if (typeof theme === 'string') return theme !== 'paper';
  if (!theme || typeof theme !== 'object') return true;
  return relativeLuminance(theme.foreground || '') > relativeLuminance(theme.background || '');
}

/**
 * Linearly interpolate two hex colors (`#rgb` or `#rrggbb`) by `ratio` in [0, 1].
 *
 * @param {string} baseColor
 * @param {string} targetColor
 * @param {number} ratio
 * @returns {string}
 */
export function mixHex(baseColor, targetColor, ratio) {
  const parse = c => {
    if (typeof c !== 'string' || !c.startsWith('#')) return null;
    const h = c.slice(1);
    const hex = h.length === 3 ? [...h].map(x => x + x).join('') : h.slice(0, 6);
    if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  };
  const a = parse(baseColor), b = parse(targetColor);
  if (!a || !b) return baseColor || targetColor || '#000000';
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  const ch = i => Math.round(a[i] + (b[i] - a[i]) * r).toString(16).padStart(2, '0');
  return `#${ch(0)}${ch(1)}${ch(2)}`;
}

/**
 * Pick the highest-contrast foreground token from `theme` for a given solid fill color.
 *
 * @param {string} fill
 * @param {{ foreground?: string, background?: string, surface?: string, accent_foreground?: string, accentFg?: string }} theme
 * @returns {string}
 */
export function solidText(fill, theme) {
  const bg = relativeLuminance(fill);
  const contrast = color => {
    const fg = relativeLuminance(color);
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  };
  const candidates = [
    theme?.foreground,
    theme?.background,
    theme?.surface,
    theme?.accent_foreground,
    theme?.accentFg,
  ].filter(Boolean);
  if (!candidates.length) return '#ffffff';
  return candidates.reduce((best, color) => (contrast(color) > contrast(best) ? color : best), candidates[0]);
}

/**
 * Derive micro-surface tonal ladder from any active theme object (Plan B: Tonal Layering).
 * Dark themes step cleanly from recessed well -> panel base -> elevated pod/card without border boxes;
 * light themes step cleanly in the opposite direction while preserving contrast.
 *
 * @param {{ foreground?: string, background?: string, surface?: string, raised?: string, accent?: string, border?: string }} t
 */
export function tonalSurfaces(t) {
  const dark = isDarkTheme({
    foreground: t?.foreground || '#eeeeee',
    background: t?.background || t?.surface || '#111318',
  });
  const bg = t?.background || t?.surface || (dark ? '#111318' : '#ffffff');
  const surface = t?.surface || (dark ? '#1a1d24' : '#f7f6f3');
  const accent = t?.accent || '#58a6ff';
  const fg = t?.foreground || (dark ? '#eeeeee' : '#1e1f22');
  const border = t?.border || (dark ? '#333333' : '#dedcd5');

  if (dark) {
    const sameSurface = surface.toLowerCase() === bg.toLowerCase();
    const pod = sameSurface ? mixHex(bg, '#ffffff', 0.045) : mixHex(bg, surface, 0.42);
    const card = sameSurface ? mixHex(bg, '#ffffff', 0.055) : mixHex(bg, surface, 0.52);
    const chipHover = mixHex(bg, '#ffffff', 0.065);
    const chipOpen = withAlpha(accent, 0.16);
    const chipOpenBorder = withAlpha(accent, 0.34);
    const hairline = withAlpha(border, 0.42);
    return {
      dark: true,
      well: mixHex(bg, '#000000', 0.36),
      tabBar: mixHex(bg, '#000000', 0.18),
      pod,
      podWell: mixHex(bg, '#000000', 0.24),
      card,
      chip: mixHex(bg, '#000000', 0.30),
      chipHover,
      chipOpen,
      chipOpenBorder,
      segActive: t?.raised || mixHex(bg, '#ffffff', 0.10),
      softChip: withAlpha(fg, 0.075),
      softChipHover: withAlpha(fg, 0.045),
      pillMuted: withAlpha(fg, 0.065),
      hairline,
      // Canonical cross-client semantic aliases
      borderSubtle: hairline,
      hover: chipHover,
      selected: chipOpen,
      tonalGroupBg: pod,
      tonalCardBg: card,
    };
  }

  const pod = mixHex(bg, '#000000', 0.03);
  const card = mixHex(bg, '#000000', 0.032);
  const chipHover = mixHex(bg, '#000000', 0.09);
  const chipOpen = withAlpha(accent, 0.12);
  const chipOpenBorder = withAlpha(accent, 0.30);
  const hairline = withAlpha(border, 0.65);
  return {
    dark: false,
    well: mixHex(bg, '#000000', 0.055),
    tabBar: surface,
    pod,
    podWell: bg,
    card,
    chip: mixHex(bg, '#000000', 0.055),
    chipHover,
    chipOpen,
    chipOpenBorder,
    segActive: bg,
    softChip: withAlpha(fg, 0.068),
    softChipHover: withAlpha(fg, 0.04),
    pillMuted: withAlpha(fg, 0.06),
    hairline,
    // Canonical cross-client semantic aliases
    borderSubtle: hairline,
    hover: chipHover,
    selected: chipOpen,
    tonalGroupBg: pod,
    tonalCardBg: card,
  };
}
