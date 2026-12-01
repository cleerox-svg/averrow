# Averrow UI Standard — v1.0
> **NOTE:** `RESTRUCTURE_SPEC.md` is the authoritative source for new development.
> This document remains as a component quick-reference for the depth treatment and color tokens.
> When in conflict, RESTRUCTURE_SPEC.md wins.
# April 2026 — Source of truth for all Claude Code sessions
# Every component, token, and pattern locked here first

---

## WHAT THIS IS

This document defines the Averrow visual language.
Every Claude Code session that touches UI must reference this first.
No inline styles, no one-off glass treatments, no flat colors.
Every surface uses this system or it gets rewritten.

---

## THE 5 DEPTH RULES

These 5 properties applied together create the dimensional look.
Every card, panel, button, and badge in the platform uses some combination.

```
1. GRADIENT FILL
   Not flat rgba. Always a gradient from lighter-dark to deeper-dark.
   light edge: rgba(22,30,48,0.85)
   deep edge:  rgba(12,18,32,0.95)
   direction:  160deg for cards, 145deg for buttons, 150deg for accented

2. TOP RIM HIGHLIGHT
   inset 0 1px 0 rgba(255,255,255,0.14)
   Simulates light hitting the top edge of glass.
   This is the single biggest contributor to perceived depth.
   Accent-colored surfaces use: inset 0 1px 0 [accent-color]30

3. BOTTOM RIM SHADOW
   inset 0 -1px 0 rgba(0,0,0,0.40)
   Pushes the bottom edge back. Creates the "physical object" feel.
   Without this, the top highlight looks like a sticker not glass.

4. OUTER DEPTH SHADOW
   0 8px 32px rgba(0,0,0,0.60)
   Lifts the element off the background layer.
   Elevated surfaces: 0 12px 48px rgba(0,0,0,0.75)

5. ACCENT GLOW (active/colored elements only)
   0 0 20px [accent]18
   Data drives the light — amber for live data, red for critical,
   blue for infrastructure, green for healthy/operational.
   Never apply glow to neutral/inactive elements.
```

---

## COLOR TOKENS

```typescript
// PRIMARY ACCENTS
AMBER     = '#E5A832'  // Afterburner — primary accent, live data, CTAs
AMBER_DIM = '#B8821F'  // Gradient pair for solid buttons/avatars

RED       = '#C83C3C'  // Signal Red — critical, threats, alerts, danger
RED_DIM   = '#8B1A1A'  // Gradient pair

BLUE      = '#0A8AB5'  // Wing Blue — infrastructure, agents, info
BLUE_DIM  = '#065A78'  // Gradient pair

GREEN     = '#3CB878'  // Operational — healthy, feeds active, pass
GREEN_DIM = '#1A6B3C'  // Gradient pair

// BACKGROUND LAYERS
BG_DEEP   = '#060A14'  // Page background — the void
BG_L1     = rgba(22,30,48,0.85)   // Card surface light edge
BG_L2     = rgba(12,18,32,0.95)   // Card surface deep edge
BG_SIDEBAR = rgba(10,16,30,0.92)  // Sidebar/elevated panels

// BORDERS
BORDER_BASE     = rgba(255,255,255,0.09)  // Standard card border
BORDER_ELEVATED = rgba(255,255,255,0.11)  // Panels, modals
BORDER_ACCENT   = [accent]30              // Colored card border
BORDER_CRITICAL = rgba(239,68,68,0.35)    // Critical state border

// TEXT
TEXT_PRIMARY   = rgba(255,255,255,0.92)  // Headings, names, key data
TEXT_SECONDARY = rgba(255,255,255,0.72)  // Descriptions, subtitles
TEXT_TERTIARY  = rgba(255,255,255,0.56)  // Labels, metadata, timestamps
TEXT_MUTED     = rgba(255,255,255,0.47)  // Placeholders, quietest readable text (AA on composited surfaces)
TEXT_ACCENT    = [accent color]          // Live numbers, CTAs, active states
```

---

## SEVERITY SYSTEM

`text` is `var(--sev-*-text)` (tokens.css), not a literal hex — it
resolves to the same hex shown for `dot`'s sibling values in dark mode,
and to a darker, AA-contrast-checked hex in `[data-theme="light"]`.
Never hardcode the dark-mode hex directly; that's exactly the drift
this table used to have (S2.3 design review, 2026-07).

```typescript
const SEV = {
  critical: {
    dot:    '#f87171',
    bg:     'rgba(239,68,68,0.10)',
    border: 'rgba(239,68,68,0.30)',
    text:   'var(--sev-critical-text)',
    glow:   'rgba(239,68,68,0.50)',
    dim:    '#7f1d1d',
  },
  high: {
    dot:    '#fb923c',
    bg:     'rgba(249,115,22,0.08)',
    border: 'rgba(249,115,22,0.25)',
    text:   'var(--sev-high-text)',
    glow:   'rgba(249,115,22,0.50)',
    dim:    '#7c2d12',
  },
  medium: {
    dot:    '#fbbf24',
    bg:     'rgba(229,168,50,0.08)',
    border: 'rgba(229,168,50,0.22)',
    text:   'var(--sev-medium-text)',
    glow:   'rgba(229,168,50,0.50)',
    dim:    '#78350f',
  },
  low: {
    dot:    '#60a5fa',
    bg:     'rgba(59,130,246,0.07)',
    border: 'rgba(59,130,246,0.20)',
    text:   'var(--sev-low-text)',
    glow:   'rgba(59,130,246,0.40)',
    dim:    '#1e3a5f',
  },
  info: {
    dot:    '#4ade80',
    bg:     'rgba(74,222,128,0.07)',
    border: 'rgba(74,222,128,0.15)',
    text:   'var(--sev-info-text)',
    glow:   'rgba(74,222,128,0.40)',
    dim:    '#14532d',
  },
};
```

---

## EMAIL GRADE SYSTEM

B/C/D/F `text` values are `var(--sev-*-text)` for the same reason as
above. A+/A keep their literal `#6ee7b7` — it's a distinct, brighter
green than `--sev-info-text` and doesn't byte-match any severity token.

```typescript
const GRADE = {
  'A+': { bg: 'linear-gradient(135deg,rgba(16,185,129,0.25),rgba(16,185,129,0.10))', border: 'rgba(16,185,129,0.50)', text: '#6ee7b7', glow: 'rgba(16,185,129,0.30)' },
  'A':  { bg: 'linear-gradient(135deg,rgba(16,185,129,0.20),rgba(16,185,129,0.08))', border: 'rgba(16,185,129,0.40)', text: '#6ee7b7', glow: 'rgba(16,185,129,0.25)' },
  'B':  { bg: 'linear-gradient(135deg,rgba(59,130,246,0.18),rgba(59,130,246,0.07))', border: 'rgba(59,130,246,0.35)', text: 'var(--sev-low-text)', glow: 'rgba(59,130,246,0.25)' },
  'C':  { bg: 'linear-gradient(135deg,rgba(229,168,50,0.18),rgba(229,168,50,0.07))',  border: 'rgba(229,168,50,0.35)',  text: 'var(--sev-medium-text)', glow: 'rgba(229,168,50,0.25)' },
  'D':  { bg: 'linear-gradient(135deg,rgba(249,115,22,0.18),rgba(249,115,22,0.07))',  border: 'rgba(249,115,22,0.35)',  text: 'var(--sev-high-text)', glow: 'rgba(249,115,22,0.25)' },
  'F':  { bg: 'linear-gradient(135deg,rgba(239,68,68,0.22),rgba(239,68,68,0.08))',    border: 'rgba(239,68,68,0.45)',   text: 'var(--sev-critical-text)', glow: 'rgba(239,68,68,0.30)' },
};
```

---

## CORE COMPONENTS

### 1. DeepCard — The Foundation

> **Removed in UI consolidation Phase 1 PR6a (2026-10).** `components/ui/DeepCard.tsx` was a re-export of `Card` and is deleted; every call site now uses `Card` (`import { Card } from '@/design-system/components'`). The variants below are `Card`'s variants. The code excerpt is retained as historical reference only.

Four variants. Every card in the platform is one of these.

```tsx
// packages/averrow-ops/src/components/ui/DeepCard.tsx

type DeepVariant = 'base' | 'elevated' | 'active' | 'critical';

interface DeepCardProps {
  children: React.ReactNode;
  variant?: DeepVariant;
  accentColor?: string;   // drives glow + border + rim on 'active'
  style?: React.CSSProperties;
  className?: string;
  onClick?: () => void;
}

const VARIANT_CONFIG = {
  // Standard content — Layer 2
  base: {
    bg:     'linear-gradient(160deg, rgba(22,30,48,0.85) 0%, rgba(12,18,32,0.95) 100%)',
    border: 'rgba(255,255,255,0.09)',
    rim:    'rgba(255,255,255,0.14)',
    shadow: '0 8px 32px rgba(0,0,0,0.60)',
  },
  // Panels, modals, dropdowns — Layer 3
  elevated: {
    bg:     'linear-gradient(160deg, rgba(18,26,44,0.92) 0%, rgba(8,12,24,0.98) 100%)',
    border: 'rgba(255,255,255,0.11)',
    rim:    'rgba(255,255,255,0.18)',
    shadow: '0 12px 48px rgba(0,0,0,0.75)',
  },
  // Live data, metrics — amber glow — Layer 4
  active: {
    bg:     'linear-gradient(160deg, rgba(22,30,48,0.85) 0%, rgba(12,18,32,0.95) 100%)',
    border: 'rgba(229,168,50,0.22)',
    rim:    'rgba(229,168,50,0.35)',
    shadow: '0 8px 32px rgba(0,0,0,0.60), 0 0 20px rgba(229,168,50,0.10)',
  },
  // Critical/high-severity — red glow
  critical: {
    bg:     'linear-gradient(150deg, rgba(40,12,12,0.95) 0%, rgba(15,8,8,0.98) 100%)',
    border: 'rgba(239,68,68,0.35)',
    rim:    'rgba(239,68,68,0.45)',
    shadow: '0 8px 32px rgba(0,0,0,0.70), 0 0 24px rgba(239,68,68,0.15)',
  },
};

export function DeepCard({
  children, variant = 'base', accentColor,
  style = {}, className = '', onClick
}: DeepCardProps) {
  // Allow accentColor to override border/rim/glow on 'active' variant
  const cfg = { ...VARIANT_CONFIG[variant] };
  if (accentColor && variant === 'active') {
    cfg.border = `${accentColor}30`;
    cfg.rim    = `${accentColor}40`;
    cfg.shadow = `0 8px 32px rgba(0,0,0,0.60), 0 0 20px ${accentColor}18`;
  }

  return (
    <div
      onClick={onClick}
      className={className}
      style={{
        background:           cfg.bg,
        backdropFilter:       'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        border:               `1px solid ${cfg.border}`,
        boxShadow:            [
          cfg.shadow,
          `inset 0 1px 0 ${cfg.rim}`,
          'inset 0 -1px 0 rgba(0,0,0,0.40)',
        ].join(', '),
        borderRadius:         16,
        position:             'relative',
        overflow:             'hidden',
        cursor:               onClick ? 'pointer' : 'default',
        ...style,
      }}
    >
      {/* Top rim light — the most important depth signal */}
      <div style={{
        position:   'absolute', top: 0, left: 0, right: 0, height: 1,
        background: `linear-gradient(90deg, transparent, ${cfg.rim} 25%, ${cfg.rim} 75%, transparent)`,
        pointerEvents: 'none', zIndex: 2,
      }} />
      {/* Bottom rim shadow */}
      <div style={{
        position:   'absolute', bottom: 0, left: 0, right: 0, height: 1,
        background: 'rgba(0,0,0,0.50)',
        pointerEvents: 'none', zIndex: 2,
      }} />
      {children}
    </div>
  );
}
```

**Usage:**
```tsx
// Standard card
<DeepCard>...</DeepCard>

// Panel / modal
<DeepCard variant="elevated">...</DeepCard>

// Live stat (amber glow)
<DeepCard variant="active">...</DeepCard>

// Branded accent color
<DeepCard variant="active" accentColor="#0A8AB5">...</DeepCard>

// Critical alert
<DeepCard variant="critical">...</DeepCard>
```

---

### 2. DimensionalAvatar — Solid gradient avatar

> **Removed in PR6a (2026-10).** `components/ui/DimensionalAvatar.tsx`, `Avatar.tsx` and `BrandAvatar.tsx` are deleted. Entity avatars use the shared kit `Avatar` (`@averrow/shared/ui`, re-exported by `@/design-system/components`): `size={40} glow` is the old BrandAvatar look, `tone="neutral"` the quiet list-row tile, and `label` makes a standalone avatar `role="img"`. User avatars stay initials-only (`UserAvatar`). The code excerpt is retained as historical reference only.

Used for: brand initials, user avatar, threat actor, org logo placeholders.
This is what makes the "CL" button and brand avatars look physical.

```tsx
// packages/averrow-ops/src/components/ui/DimensionalAvatar.tsx

interface DimensionalAvatarProps {
  name: string;          // uses first character
  color: string;         // solid gradient top color
  dimColor?: string;     // solid gradient bottom color (default: darken color)
  size?: number;         // px, default 40
  radius?: number;       // border-radius px, default 12
  fontSize?: number;     // default auto from size
}

export function DimensionalAvatar({
  name, color, dimColor, size = 40, radius = 12, fontSize
}: DimensionalAvatarProps) {
  const dim = dimColor ?? `${color}80`; // fallback: 50% opacity
  const fs  = fontSize ?? Math.round(size * 0.375);

  return (
    <div style={{
      width:  size, height: size, borderRadius: radius,
      flexShrink: 0,
      // Solid gradient — NO opacity suffix — this is the key difference
      background: `linear-gradient(145deg, ${color}, ${dim})`,
      border:     `1px solid ${color}70`,
      boxShadow: [
        `0 ${Math.round(size*0.1)}px ${Math.round(size*0.35)}px rgba(0,0,0,0.70)`, // depth
        'inset 0 1px 0 rgba(255,255,255,0.28)',                                     // top rim
        'inset 0 -1px 0 rgba(0,0,0,0.45)',                                          // bottom rim
        `0 0 ${Math.round(size*0.45)}px ${color}35`,                               // outer glow
      ].join(', '),
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontSize: fs, fontWeight: 900,
      color: '#fff',
      textShadow: '0 1px 3px rgba(0,0,0,0.65)',
    }}>
      {name[0]?.toUpperCase() ?? '?'}
    </div>
  );
}
```

**Usage:**
```tsx
// Brand avatar — red
<DimensionalAvatar name="Acme Corp" color="#C83C3C" dimColor="#8B1A1A" />

// User avatar
<DimensionalAvatar name="Claude Leroux" color="#C83C3C" dimColor="#8B1A1A" size={36} radius={11} />

// Threat actor — blue
<DimensionalAvatar name="APT-Phantom" color="#0A8AB5" dimColor="#065A78" />

// Organization — amber
<DimensionalAvatar name="LRX Enterprises" color="#E5A832" dimColor="#B8821F" />
```

---

### 3. SeverityChip — legacy alias for Badge

> **Removed in PR6a (2026-10).** `SeverityChip.tsx`, `SeverityPill.tsx` and the ops `Badge.tsx` are deleted. `Badge` is the shared kit component (accepts any/unknown/null `severity`, plus `status`, `context`, `verdict`, `classification`). The code excerpt is retained as historical reference only.

Superseded by `Badge` (§ CORE COMPONENTS). `SeverityChip.tsx` is now a
12-line compatibility wrapper that renders `<Badge severity={...} />` —
it no longer owns its own SEV_CONFIG, sizing, or JSX; that logic lives
in `Badge.tsx` (see the canonical `SEV` config under SEVERITY SYSTEM
above, whose `text` values are `var(--sev-*-text)` tokens, not literal
hex). Existing call sites keep working unchanged; **new code should
import `Badge` directly** (`@/design-system/components`).

```tsx
// packages/averrow-ops/src/components/ui/SeverityChip.tsx
import { Badge } from './Badge';
import type { Severity, BadgeSize } from './Badge';

export interface SeverityChipProps {
  severity: Severity;
  size?:    BadgeSize;
  pulse?:   boolean;
}

export function SeverityChip({ severity, size = 'sm', pulse = false }: SeverityChipProps) {
  return <Badge severity={severity} size={size} pulse={pulse} />;
}
```

---

### 4. GlowNumber — Animated metric with text shadow (retired in PR6b)

> `GlowNumber` and the ops `StatCard` were deleted; stat numbers are rendered by the
> shared `StatTile` (`@averrow/shared/ui`). The spec below is kept for history.

Used for: all stat tile numbers, threat counts, key metrics.

```tsx
// packages/averrow-ops/src/components/ui/GlowNumber.tsx
import { useCountUp } from '@/hooks/useCountUp';

interface GlowNumberProps {
  value: number;
  color: string;          // accent color — drives the glow
  size?: 'sm'|'md'|'lg'|'xl';
  animate?: boolean;      // CountUp on mount, default true
  format?: 'number'|'compact'; // compact: 1.2K, 25.6K etc
}

const SIZE_MAP = {
  sm: { fontSize: 18, letterSpacing: -0.5 },
  md: { fontSize: 24, letterSpacing: -0.5 },
  lg: { fontSize: 32, letterSpacing: -1 },
  xl: { fontSize: 42, letterSpacing: -2 },
};

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n/1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `${(n/1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

export function GlowNumber({
  value, color, size = 'lg', animate = true, format = 'number'
}: GlowNumberProps) {
  const counted = useCountUp(animate ? value : 0, animate ? value : 0);
  const display = format === 'compact' ? compact(counted) : counted.toLocaleString();
  const sz = SIZE_MAP[size];

  return (
    <span style={{
      fontSize:     sz.fontSize,
      fontWeight:   900,
      fontFamily:   'monospace',
      letterSpacing: sz.letterSpacing,
      color,
      textShadow:   `0 0 20px ${color}60, 0 0 40px ${color}30`,
      tabularNums:  true,
    }}>
      {display}
    </span>
  );
}
```

---

### 5. SectionLabel — Consistent section headers

Used everywhere a section needs a label: "BRANDS AT RISK", "LATEST INTEL", etc.

```tsx
// packages/averrow-ops/src/components/ui/SectionLabel.tsx

interface SectionLabelProps {
  label: string;
  accent?: string;        // left bar color, default AMBER
  action?: string;        // right-side link text
  onAction?: () => void;
  attribution?: string;   // "Powered by Observer" style footnote
}

export function SectionLabel({
  label, accent = '#E5A832', action, onAction, attribution
}: SectionLabelProps) {
  return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:11 }}>
      <div style={{ display:'flex', alignItems:'center', gap:10 }}>
        {/* Accent bar */}
        <div style={{
          width: 2, height: 14, borderRadius: 99,
          background: `linear-gradient(180deg, ${accent}, transparent)`,
          flexShrink: 0,
        }} />
        <div>
          <span style={{
            fontSize: 9, fontFamily: 'monospace', letterSpacing: '0.20em',
            color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase',
            fontWeight: 700,
          }}>
            {label}
          </span>
          {attribution && (
            <span style={{
              fontSize: 8, fontFamily: 'monospace',
              color: 'rgba(255,255,255,0.22)', marginLeft: 8,
            }}>
              {attribution}
            </span>
          )}
        </div>
      </div>
      {action && (
        <span onClick={onAction} style={{
          fontSize: 11, color: accent, cursor: 'pointer', fontWeight: 700,
          textShadow: `0 0 10px ${accent}60`,
        }}>
          {action} →
        </span>
      )}
    </div>
  );
}
```

---

### 6. DimensionalButton — Primary and secondary buttons

> **Removed in PR6a (2026-10).** `components/ui/DimensionalButton.tsx` was a re-export of `Button` and is deleted; use `Button` from `@/design-system/components`.

```tsx
// packages/averrow-ops/src/components/ui/DimensionalButton.tsx

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

interface DimensionalButtonProps {
  children: React.ReactNode;
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  fullWidth?: boolean;
  onClick?: () => void;
  disabled?: boolean;
}

const BUTTON_CONFIG = {
  primary: {
    bg:     `linear-gradient(135deg, #E5A832, #B8821F)`,
    border: 'rgba(229,168,50,0.60)',
    color:  '#000',
    rim:    'rgba(255,255,255,0.30)',
    shadow: '0 4px 16px rgba(229,168,50,0.40), 0 2px 4px rgba(0,0,0,0.40)',
    hover:  'linear-gradient(135deg, #F0B83C, #C8921F)',
  },
  secondary: {
    bg:     'linear-gradient(160deg, rgba(22,30,48,0.90), rgba(12,18,32,0.98))',
    border: 'rgba(255,255,255,0.12)',
    color:  'rgba(255,255,255,0.80)',
    rim:    'rgba(255,255,255,0.14)',
    shadow: '0 4px 16px rgba(0,0,0,0.40)',
    hover:  'linear-gradient(160deg, rgba(30,40,60,0.95), rgba(15,22,36,0.99))',
  },
  danger: {
    bg:     `linear-gradient(135deg, #C83C3C, #8B1A1A)`,
    border: 'rgba(239,68,68,0.60)',
    color:  '#fff',
    rim:    'rgba(255,120,120,0.35)',
    shadow: '0 4px 16px rgba(239,68,68,0.35), 0 2px 4px rgba(0,0,0,0.40)',
    hover:  'linear-gradient(135deg, #D84C4C, #9B2A2A)',
  },
  ghost: {
    bg:     'transparent',
    border: 'rgba(255,255,255,0.10)',
    color:  'rgba(255,255,255,0.60)',
    rim:    'transparent',
    shadow: 'none',
    hover:  'rgba(255,255,255,0.05)',
  },
};

const SIZE_CONFIG = {
  sm: { fontSize: 10, padding: '6px 14px',  radius: 8,  fontWeight: 700 },
  md: { fontSize: 11, padding: '9px 20px',  radius: 10, fontWeight: 800 },
  lg: { fontSize: 12, padding: '12px 28px', radius: 12, fontWeight: 800 },
};

export function DimensionalButton({
  children, variant = 'primary', size = 'md',
  fullWidth = false, onClick, disabled = false
}: DimensionalButtonProps) {
  const c = BUTTON_CONFIG[variant];
  const z = SIZE_CONFIG[size];

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        display:        'inline-flex',
        alignItems:     'center',
        justifyContent: 'center',
        width:          fullWidth ? '100%' : 'auto',
        background:     c.bg,
        border:         `1px solid ${c.border}`,
        borderRadius:   z.radius,
        color:          c.color,
        fontSize:       z.fontSize,
        fontWeight:     z.fontWeight,
        fontFamily:     'monospace',
        letterSpacing:  '0.06em',
        textTransform:  'uppercase',
        padding:        z.padding,
        cursor:         disabled ? 'not-allowed' : 'pointer',
        opacity:        disabled ? 0.4 : 1,
        boxShadow:      [
          c.shadow,
          `inset 0 1px 0 ${c.rim}`,
          'inset 0 -1px 0 rgba(0,0,0,0.30)',
        ].join(', '),
        transition:     'all 0.15s ease',
        outline:        'none',
      }}
    >
      {children}
    </button>
  );
}
```

---

### 7. LiveIndicator — Pulsing live status dot

```tsx
// packages/averrow-ops/src/components/ui/LiveIndicator.tsx
// Already built in Phase 8a — ensure it matches this spec

export function LiveIndicator({
  label = 'LIVE', active = true, color = '#22c55e'
}: { label?: string; active?: boolean; color?: string }) {
  return (
    <div style={{ display:'flex', alignItems:'center', gap:6 }}>
      <div style={{ position:'relative', width:8, height:8 }}>
        {active && (
          <div style={{
            position:'absolute', inset:0, borderRadius:'50%',
            background:color, opacity:0.65,
            animation:'live-ping 1.6s ease-in-out infinite',
          }} />
        )}
        <div style={{
          position:'relative', width:8, height:8, borderRadius:'50%',
          background: active ? color : 'rgba(255,255,255,0.20)',
          boxShadow: active ? `0 0 8px ${color}90` : 'none',
        }} />
      </div>
      <span style={{
        fontSize:8, fontFamily:'monospace', letterSpacing:'0.18em',
        color: active ? 'var(--text-tertiary)' : 'var(--text-muted)',
        textTransform:'uppercase',
      }}>
        {label}
      </span>
    </div>
  );
}
```

---

### 8. DeepBackground — Page atmosphere layer

> **Removed in UI consolidation Phase 1 PR3 (2026-10).** `components/ui/DeepBackground.tsx` was deleted along with the legacy Shell; the v4 shell (`components/layout/ShellV4.tsx`) owns the page atmosphere. The spec below is retained as historical reference only — do not import it.

```tsx
// packages/averrow-ops/src/components/ui/DeepBackground.tsx
// Already built in Phase 8a — this is the locked spec

export function DeepBackground() {
  return (
    <div style={{ position:'fixed', inset:0, zIndex:-1, overflow:'hidden', pointerEvents:'none' }}>
      {/* Base */}
      <div style={{ position:'absolute', inset:0, background:'#060A14' }} />
      {/* Top-left fog — intelligence origin */}
      <div style={{ position:'absolute', top:-120, left:-80, width:460, height:460, borderRadius:'50%', background:'rgba(10,37,64,0.40)', filter:'blur(130px)' }} />
      {/* Bottom-right amber — data activity */}
      <div style={{ position:'absolute', bottom:-140, right:-80, width:420, height:420, borderRadius:'50%', background:'rgba(229,168,50,0.055)', filter:'blur(150px)' }} />
      {/* Center screen glow */}
      <div style={{ position:'absolute', top:'35%', left:'50%', transform:'translateX(-50%)', width:700, height:300, borderRadius:'50%', background:'rgba(10,37,90,0.12)', filter:'blur(180px)' }} />
      {/* Subtle grid */}
      <div style={{ position:'absolute', inset:0, opacity:0.018, backgroundImage:'linear-gradient(rgba(255,255,255,0.15) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,0.15) 1px,transparent 1px)', backgroundSize:'64px 64px' }} />
      {/* Noise grain */}
      <div style={{ position:'absolute', inset:0, opacity:0.025, backgroundImage:`url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")`, backgroundSize:'128px 128px' }} />
    </div>
  );
}
```

---

## Shared kit (`@averrow/shared/ui`)

Phase 1 PR5 (`docs/UI_CONSOLIDATION_PLAN_2026-10.md`). Source:
`packages/shared/src/ui/`, single barrel `index.ts`. Named exports only; no `@/`
or router imports, so ops and tenant render it identically. **New code imports
from the kit.** The legacy ops primitives documented above are collapsed into it
by PR6 (6a done: Badge, Tabs, FilterBar, Sparkline, Avatar, PageHeader; 6b done:
states and stat tiles; 6c done: Card and tables).

```tsx
import {
  Badge, StatTile, PageState, pageStateKind,
  DataTable, Table, Th, Td, Tabs, FilterBar,
  PageHeader, WorkspaceEmbedContext, WorkspaceEmbedProvider, useWorkspaceEmbed,
  Sparkline, Avatar, Button, Card,
} from '@averrow/shared/ui';
```

- **Avatar is for entities only** (brands, orgs, providers, actors). User avatars
  stay initials-only via `@averrow/shared/avatar` (`parseInitials`,
  `colorForUserId`, `SELF_AVATAR_COLOR`); there is no `avatarUrl` prop.
- **`PageState`**: `kind` (`loading | empty | clear | error | locked`) is
  required, no default. Error is never shown as empty or `0`. Derive it with
  `pageStateKind({ isLoading, isError, isEmpty })` (error > loading > empty;
  returns `null` when the data should render).
- **`PageHeader` inside a `TabbedWorkspace`** drops its `<h1>` and subtitle (the
  workspace owns the one h1); badge/meta/actions stay. Enabled by
  `WorkspaceEmbedProvider`/context, or the `embedded` prop.
- **`DataTable`**: the first click on a sortable column sorts descending; later
  clicks flip asc/desc.
- **Text colour**: `--text-secondary` or the `--sev-*-text` tokens for any text
  that must be read, not `--text-tertiary`/`--text-muted`.
- **Focus**: Tabs, Table (header cells, rows, scroll region) and FilterBar pills
  use `focus-visible:outline` (amber; inset inside scroll containers so it is
  not clipped). Button, StatTile and the PageHeader back control use the amber
  ring (`focus-visible:ring-2`).

**Shell modules (`ui/shell/`, shared with FarmTrack).** The three top-bar modules
are props-driven and live in the kit, so Averrow, the tenant app and FarmTrack
(which vendors `packages/shared/src` verbatim and cannot edit it) render the same
menu, search trigger and bell. No router, icon library or data layer: icons are
`ReactNode` props (kit defaults exist), navigation is callbacks or `renderLink`
(a router `<Link>`), and every trigger / root / item takes `data-testid`. Apps
feed them data in a thin wrapper (ops: `components/UserAvatar.tsx`,
`NotificationBell.tsx`). No new `exports` path; import from `@averrow/shared/ui`.

- **`AccountMenu`**: avatar trigger + menu (popover desktop, Sheet compact). Props: `name`,
  `initials`, `email`, `role` (`{ label, tone }`, the app supplies its own roles),
  `hasPasskey` (`undefined` hides it), `links[]` (label, icon, tone, `onSelect`,
  optional `count`/`countCritical`), `themeValue`/`onThemeChange` (Auto | Dark | Light),
  `afterAppearance` slot (compose `MenuLabel` + `MenuRadioGroup`, e.g. FarmTrack's
  "Look"), optional `switchAccount`, `signOut`, `versionLabel`, `triggerClassName`.
- **`SearchTrigger`**: the ⌘K button (`label`, `shortcut`, `aria-label`, `onOpen`,
  `icon`, `className`). 300px field; fills the bar at <=900px; 44px icon-only at <=480px.
- **`NotificationBell`**: trigger + 99+ badge (red only with an unread critical) +
  polite live region + popover / full-height Sheet + header (Mark all read, All | Unread)
  + footer links + loading / error / empty. Data by props (`items`, `unreadCount`,
  `hasCritical`, `loading`, `error`, callbacks). Optional: `renderBanner` slot (ops
  triage row), `onSnooze`/`snoozeOptions`/`onDone` row actions, `onOpenChange` for
  lazy fetching. Rows (`NotificationRow`, `DayHeading`, `NotificationRowSkeletons`) and
  `groupByDay` are exported against the minimal `ShellNotification` shape.
- Bell footer and settings links always get `onClick: close`; a consumer that needs its own handler composes it inside `renderLink`.
- Always-dark chrome (FarmTrack): restyle with `triggerClassName` / `className`; every
  colour is a token.

**StatTile ("Instrument glass", 2026-10):** gradient-hairline surface (mask
technique, as `.ds-banner[data-variant="prominent"]`), inset top highlight, no glow
orb, no number text-shadow. Label is app sans 12px / 500 / `--text-secondary`,
**sentence case** (the CSS no longer uppercases, so write "Open alerts", not
"Open Alerts"; keep acronyms). Number 600 weight, -0.03em, tabular-nums. Styles are
`.ds-stat*` in `packages/shared/src/theme/tokens.css`. Optional props on top of
`label/value/sub/tone/accent/critical/error/onClick/asChild/footer`:
- `delta?: { value, tone?: 'good'|'bad'|'neutral', label? }` chip beside the label
  (inline after the label when the `critical` pill is present). `value` renders as
  given; `label` is the aria-label. **A delta must say what it compares to**
  ("412 more than yesterday"), never a bare "+412".
- `trend?: number[]` inline sparkline (needs >= 2 points; flat/all-zero draws a dashed
  baseline; aria-hidden, accent from `resolveStatAccent`).
- `live?: boolean` animated conic hairline (`@property --ds-stat-angle`, static accent
  hairline under reduced motion); only applies when the value is > 0 and settled.
  **At most one `live` tile per page** — it marks the single thing that needs action.
- Tone/accent is visible as the 6px label dot (hidden while loading/error, grey for a
  zero value), the trend stroke and the `live` ring. There is no glow any more.
- **Dynamic/enum labels must be formatted by the caller** (`label="Meeting"`, never a raw
  `'meeting'`): the tile does no case transform.
- **A delta must compare like-for-like periods** (full day vs full day, same window vs
  previous window); never partial-today vs full-yesterday. If the number and the
  delta/trend measure different things (backlog vs intake), say so in `sub` and drop
  the delta.
- Use `live` sparingly: at most one per page, and avoid it when a prominent banner
  already flags the same thing. It runs 3 revolutions then rests as a static hairline.

**Ops import path (PR6a):** `@/design-system/components` is the single ops barrel
(`components/ui/index.ts` is gone). It re-exports Badge, Tabs, FilterBar, Sparkline
and Avatar straight from the kit, and exports an ops `PageHeader` adapter
(`design-system/components/PageHeader.tsx`) that wraps the kit header and maps
`back.to` to a router `navigate()` (the kit has no router import). Import all of
these from the barrel. PR6b added `PageState`, `pageStateKind` and `StatTile`
(the ops `EmptyState`, `StatCard`, `StatTile`, `GlowNumber` and `PageLoader` are
gone) plus the ops-local `BreakdownCard` (titled headline-metric + breakdown rows,
formerly `DetailStatCard`). The remaining ops primitives (Button, DataRow, ...) still
live in `components/ui/`.

**Card and tables (PR6c):** `Card`, `Table`, `Th`, `Td`, `Tr` and `DataTable` are
re-exported from the kit via the barrel (`components/ui/Card.tsx` and
`components/ui/Table.tsx` are gone). `Card` takes `variant`
(`base | elevated | active | critical | flat`), `accent` (only with `active`) and
`padding`: `none | sm | md | lg` (0/12/20/24px), a number (px) or raw CSS, default
`md` (20px). Pass `padding="none"` when composing `CardHeader`/`CardContent`/
`CardFooter`. There is no `hover` prop. Use `DataTable` for column-driven tables
and `Table`/`Th`/`Td` for hand-built ones. Never put `role="button"` on a `<tr>` that contains other controls; make the first cell hold a real disclosure/name `<button>` (`aria-expanded` + `aria-controls` for an expansion row) and treat the row click as a mouse convenience. `Card variant="flat"` is for panels inset in a table or card. No raw `<table>` in ops.

**List pages (PR6b):** never branch a list on `rows.length === 0` alone. Use
`pageStateKind({ isLoading, isError, isEmpty })` (error beats loading beats empty)
and pass `onRetry={refetch}`; if a refetch fails while data is on screen, keep the
data and render `<PageState kind="error" layout="inline" />`. Stat tiles take
`value={null}` while loading (never `'—'`, `'...'` or `0`) and `error` on failure.

**AppUpdateNotice / UpdateBanner** (`@averrow/shared/ui`, `ui/update/`): the "A new version of Averrow is available" banner, mounted once per app at the top of the shell content column (`shellUrl` = `/ops/` ops, `/tenant/` tenant). Detection is `isNewBuildAvailable`: fetch the app's own shell with `?__update_check=<ts>` (`no-store`) and flag an update when it names a `/assets/*.js|css` file the running page lacks (so a CSS- or chunk-only change counts, a backend-only deploy does not: the sha is an index.html `<meta>` injected by `packages/shared/scripts/build-meta.ts`, read by `src/lib/version.ts`, never `define`d into the JS); any failure is "no update". A `vite:preloadError` (lazy chunk gone) raises the banner too. The banner has no positioning/z-index and honours safe-area insets. Checks run only while visible (focus, visibilitychange, online, every 30 min; 60 s minimum gap). Primary-tinted strip (`--primary`, `--primary-border`), `role="status"`, one Reload button, no dismiss, never auto-reloads. `reloadToLatest()` tells a waiting ops service worker to `SKIP_WAITING`, then reloads.

**Banner** (`@averrow/shared/ui`, re-exported from the ops barrel; `PlatformAlertBanner` and `AlertQueueBanner` are built on it):

| Variant | Use |
|---|---|
| `inline` (default) | Flat card with a 3px tone edge. Everyday notices. Title/message clamp to 2 lines and a "Show more" toggle appears only when the text really overflows. |
| `prominent` | Tinted surface + hairline, with an `eyebrow`. Act-now states only. Never clamped; actions sit on their own row. |

| Tone | Use |
|---|---|
| `critical` | Customer or platform impact now; needs action. `pulse` is for this tone only. |
| `high` | Degraded or at risk; act soon. |
| `medium` | Needs attention, not urgent. |
| `low` | FYI with a possible follow-up. |
| `info` | Neutral notice (unknown tones fall back to this). |
| `success` | Confirmation that something resolved. |

- `density`: `default` is page-level. `compact` is for banners inside cards, forms and settings groups (inline variant only): tinted tone fill, 1px tone border, bare 20px icon (no tile), 13-14px text, never clamped (no "Show more"; full text always shown). Compact banners do not count as the page-level banner.
- One page-level banner per page, at the top of the page content. Not sticky.
- Never repeat a stat tile's number; say what is wrong and what to do.
- At most one primary action (shared-kit `Button`); secondary actions are `secondary`/`ghost` or text links.
- `headingLevel` defaults to `'none'` (a span) and the region label carries the semantics; pass `2` only when the banner is the page's first heading level.
- Name the region with `aria-label` (or `labelFromTitle`); a caller `aria-labelledby` wins.
- No `role="alert"`. Use `role="status"` (polite) for a new critical/high platform alert.
- Details: `detailsTrigger="button"` ("Details", static label, `aria-expanded`) or `"header"` (title and message are the toggle, with a chevron).
- Dismissal persistence is the caller's job (`onDismiss`; the primitive keeps no storage).

---

## Account & Settings (kit + pages)

Owner-approved 2026-10-04 (Radix primitives allowed in the shared kit; Averrow's
account experience is the canonical reference other products copy). Full
design: `docs/ACCOUNT_DESIGN_SPEC.md`. Adoption guide: `docs/SHARED_LOGIN_SPEC.md` §2.

**Pages** — `@averrow/shared/account` (`packages/shared/src/account/`):
`ProfileSettings`, `SecuritySettings`, `NotificationSettings`, `DevicesSettings`,
`getAccountSections`. They take data + callbacks (no router, no api module).
Ops mounts them at `/settings/*`, tenant at `/tenant/account/*`.

**Product name** — page copy ("Install Averrow", "Shown across Averrow") reads
`useProductName()` (`account/product-name.tsx`), default `"Averrow"`, so Averrow
renders unchanged. A vendoring product wraps its account routes once in
`<ProductNameProvider name="FarmTrack">`. Context only, no per-page prop. New
account copy must use the hook, never a literal product name.

**Kit pieces** (all re-exported from `@averrow/shared/ui`; named exports, no `@/`
or router imports):

| Folder | Components |
|---|---|
| `ui/forms/` | `Switch`, `SegmentedControl`, `Field` / `Label` / `HelpText` / `FieldError`, `Input`, `Select` (native, styled), `TimeInput` |
| `ui/overlays/` | `Sheet`, `Dialog`, `ConfirmDialog`, `Menu` / `MenuRadioGroup` / `MenuRadioItem` / `ResponsiveMenu`, `ToastProvider` + `useToast`, `TimezoneSelect` (searchable) |
| `ui/settings/` | `SettingsShell` (desktop rail + pane, mobile list -> detail), `SettingsGroup`, `SettingsRow`, `IconTile`, `AccountHero`, `DangerZone`, `CopyField` |

Radix underneath: `react-switch`, `react-dropdown-menu`, `react-dialog`,
`react-radio-group` (+ `react-slot`), declared in `packages/shared/package.json`.
Don't re-implement these inline; use the kit.

**Tokens** (`packages/shared/src/theme/tokens.css`, theme-aware where noted):
`--violet`, `--violet-text` (Devices & App tint; light text variant),
`--tile-tint-pct` (IconTile fill, 16% dark / 20% light), `--focus-ring` (amber on
dark, `--amber-text` on light), `--scrim` (dialog/sheet backdrop), `--text-help`
(help copy at >= 4.5:1; `--text-tertiary` stays for dashboards),
`--text-on-amber` (ink on amber fills, `#0A0F1E` in both themes),
`--card-shadow-elevated` / `--card-rim-elevated` (dialog, sheet, menu, toast),
`--z-popover` (450; menus opened from inside a dialog/sheet),
`--switch-off-border` / `--switch-knob-off` (>= 3:1 off state).

**Floors on this surface** (ACCOUNT_DESIGN_SPEC §6):
- Typography: sans for prose and titles; mono only for data (times, IDs, IPs,
  counts). Prose >= 13px, mono >= 12px, badge text >= 11px.
- Touch: every interactive element >= 44x44 CSS px on touch (hit area may extend
  past the visual), rows >= 56px, adjacent targets >= 8px apart; Input/Select 44px
  tall with 16px text below 768px (no iOS zoom).
- Contrast: every `--text-*` token is AA text (2026-10 audit; light values are
  AA by construction). Required reading copy still prefers `--text-secondary`
  or higher; `--text-tertiary` for help/meta, `--text-muted` for placeholders and
  the quietest labels. Decorative glyphs are the only thing that may go dimmer.

**Opt-in props added for this surface** (defaults leave every existing call site
unchanged):

| Component | Prop | Effect |
|---|---|---|
| `Badge` | `font="sans"` | sentence-case sans label at +1px (default `mono`, uppercase) |
| `Tabs` | `size="md"` | 13px text, 44px min height (default `sm`) |
| `FilterBar` | `size="md"` | sans 13px pills, 36px (44px on coarse pointers) |
| `Card` | `overflow` | `hidden` (default) \| `visible` \| `clip`; use `clip` when a descendant needs `position: sticky` |
| `SheetContent` | `labelledBy` | id of an existing heading to use as the accessible name (replaces the built-in title) |
| `Avatar` | `shape="squircle"`, `tone="self"` | ~30% radius tile; self tone for the signed-in user (initials only, `parseInitials`) |

---

## Back controls

Use the shared `BackLink` / `useBack` / `useCloseParam` from `@averrow/shared/nav`: Back returns to the previous in-app screen and uses the `fallback` parent only on a cold start (deep link, reload, push open). Label it "Back" unless the page has a single fixed parent (then "Back to X"); never hard-code a destination for a history Back. The arrow is `aria-hidden` (BackLink does this) and the control has a visible `focus-visible` ring (BackLink default).

**System Back closes modal layers, not popovers.** On the installed PWA Back is the Android gesture, so anything modal (a scrim, a focus trap, `aria-modal`) closes on Back instead of leaving the page. Anchored popovers (desktop menus, the bell popover, selects) do not. The rule is opt-in per site; the global default stays off.
- Sheets, dialogs, confirms: `dismissOnBack` on `Dialog` / `ConfirmDialog` / `Sheet` (`@averrow/shared/ui`), or `useHistoryDismiss(open, onClose)` (`@averrow/shared/nav`). It pushes one same-URL entry through the router while open, pops it on a UI close, calls `onClose` when Back removes it, and pushes it again if the consumer refuses the close (a pending confirm). Without a Router it does nothing.
- Anything inside such a layer that navigates must **replace** the overlay's entry, or Back from the next page lands on a dead same-page entry: use `useOverlayNavigate`, `OverlayLink` or `OverlayNavLink` (`@averrow/shared/nav`; `dismissOnBack` overlays provide the context). The nav drawers, the command palette and the bell sheet (its items get `replace` from the kit) do this. `Menu`/`ResponsiveMenu` in sheet mode is deliberately NOT opted in: its item handlers are app callbacks that navigate outside the sheet's context, so they cannot replace cleanly.
- Detail drawers: put the selection in the URL (`?thing=<id>`) with `usePushedParam(param, marker)`. Open pushes (marked in history state), switching replaces, a user close pops the marked entry, an effect-driven drop replaces and never pops. The Takedowns drawer (`?takedown=<id>`) uses it; ops Alerts uses the same pattern with its own `alertPushed` marker (it predates the hook). Filter writes on such a page use `useSetSearchParamsKeepState`, so a replace keeps the marker. Never keep an open drawer in `useState` only.
- Observatory: a selection pick pushes an entry marked `obsPushed`; `clearSelection()` pops it once when the view is otherwise unchanged, else replaces; it announces "Selection cleared".
- Enabled sites: Integrations config panel and its confirm, Notifications filter sheet, the bell sheet, both mobile nav drawers, the ops command palette, the account and settings confirms (Security, Devices, notification events, Discard changes), Users and access confirms, the Page capture dialog, the Takedowns drawer, the Observatory selection.
- A Back close must never lose unsaved input: autosave the draft (e.g. Takedown internal notes: `sessionStorage` `takedown-notes-draft:<id>`, debounced, restored on reopen with a "Restored unsaved draft · Discard" row, cleared on save or discard).
- An overlay restores focus to its trigger on every close path, Back included, and to a stable fallback (the list heading) when the trigger is gone. A drawer is `role="dialog"` with `aria-modal` and `aria-labelledby`, focuses its close button on open, and is `inert` while closed (`ReportPanel`).

---

## SIDEBAR STANDARD

Shipped in Phase 6 screen 1 (#1909, 2026-11-08). The shell is
`packages/averrow-ops/src/components/layout/ShellV4.tsx` (the only ops shell),
styled by `shell-v4.css` in the same folder. Sidebar, top bar, command palette
(`CommandPalette.tsx`) and theme button (`ThemeCycleButton.tsx`) are all there.
Everything is token-driven; do not hard-code colours, sizes or timings here.

**Canvas.** Under an accent (`:root[data-accent]`, the facelift default) the
shell canvas is flat `--bg-page`: no vignette, no grid. Only the legacy look
(`FACELIFT = false`) keeps the radial vignette and masked grid. The sidebar
itself is `--bg-sidebar` with a `--border-base` right edge.

**Group labels.** Sentence-case sans at the `--type-label-*` scale (12px /
16px line, weight 500) in `--text-tertiary`. Nav group labels and palette
section headings are authored in caps and rendered through
`sentenceCase()` (`src/lib/sentence-case.ts`), which lower-cases words and keeps
the acronym set (`SOC`, `AI`, `DNS`, `CT`, `IP`, `ASN`, `URL`, `NEXUS`) upper-case.
Never uppercase or mono-space a group label. Mono is for facts (the nav
count pill, version line).

**Nav items (`.v4-item`).** Sans 13px / weight 500, `--text-secondary`, 16px icon.
- Hover darkens, never lightens. Dark: text goes to `--text-primary` with a faint
  `--bg-page` fill. Light: a 6% `--text-primary` ink fill.
- Active: text `--text-primary`, background gradient from
  `--nav-active-fill-v4-1` to `--nav-active-fill-v4-2`, inset ring
  `--nav-active-border`, glow `--nav-active-glow-v4` (theme-aware tokens in
  `tokens.css`). Active is not amber. The 3px bar uses `--primary`; under an
  accent it has no glow, and `<NavIndicator/>` (`@averrow/shared/ui`) draws the
  gliding bar instead (the per-item bar is hidden while `.v4-nav[data-glide]`).
- The count pill is a neutral pill under an accent (a count is not a primary
  action); the legacy look keeps the tinted pill.
- Transitions use `--motion-fast` / `--ease-standard` with `120ms` / `ease`
  fallbacks; the mobile drawer uses `--motion-slow`, the palette `--motion-base`.
  `prefers-reduced-motion` disables them.
- Focus: `outline: 2px solid var(--focus-ring)` (`--text-primary` in light).
  Mobile hit targets are 44px.

**Accessibility structure.** Each nav group is `role="group"` with
`aria-labelledby` pointing at its label's id (`v4-grp-<slug>`). Palette sections
do the same (`.cmdk-group`, label `.cmdk-group-label`).

**Offline status.** `.v4-offline` inside `.v4-top-right` (with the bell and
avatar) is an always-mounted `role="status"` / `aria-live="polite"` region, so
assistive tech announces the change. It is empty (and hidden by `:empty`)
unless `navigator.onLine === false`, then shows a WifiOff icon and "Offline"
in `--sev-medium-text`. No pulse.

**Theme button.** `ThemeCycleButton` sits in the sidebar footer (`.v4-foot`,
styled `.v4-theme-btn`), not the top bar: `--text-tertiary`, `--text-primary`
on hover, 44px minimum target.

---

## TABLE ROW STANDARD

Every clickable data row in every table. Hover is token-driven and **never
amber**, and never lightens the surface (Phase 6, screen 3a):

- Dark: a faint `--bg-page` fill (darker than the card), text moves to
  `--text-primary`.
- Light: `color-mix(in srgb, var(--text-primary) 6%, transparent)` (darkens).
- Transition: `background-color var(--motion-fast, 120ms) var(--ease-standard, ease)`.
- Focus (keyboard control inside the row): `outline: 2px solid var(--focus-ring)`
  (light: `--text-primary`), offset 2px. The row click is a mouse convenience;
  a real `<button>` inside the row is the keyboard control.
- A selected row uses `--primary-tint`.
- Severity rows keep their severity left border at the full `--sev-*` colour on hover (it does not fade);
  there is no amber / primary left-border slide.

```css
.data-row { border-left: 2px solid transparent; cursor: pointer;
  transition: background-color var(--motion-fast, 120ms) var(--ease-standard, ease); }
:root[data-accent] .data-row:hover { background: var(--bg-page); }
:root[data-accent][data-theme="light"] .data-row:hover {
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}
```

First adopter: the Alerts tab (`features/alerts/alerts.css`, scoped under
`.alerts-v4`). The global `.data-row` rules in ops `index.css` apply the same
token hover under `:root[data-accent]` (no glow gradient, no primary/amber left
rail; severity rows hold the full `--sev-*` rail); the legacy primary-glow
rules remain only for `FACELIFT = false`.

**Console chrome and Alerts (Phase 6, screen 3a).** The Console crumb is a
sentence-case `--type-label-*` label, the title uses `--type-display-*`, there
is no "LIVE" ping, and the section switcher is the kit `Tabs`
(`variant="underline" size="md"`: `role="tablist"`, `aria-selected`, arrow keys).
Tab bodies sit in a `role="tabpanel"`. The Alerts tab uses `alerts.css` roles
(`al-label`, `al-body`, `al-chip`, `al-pill`) instead of mono/uppercase utility
classes: mono only for domains, handles and ids; tabular figures for counts,
times and scores; chips and pills are token-coloured; actions are `KitButton`.
Kit `StatTile` hover ring is `--border-strong` (not the tile accent).

---

## REQUIRED CSS ANIMATIONS

Add to `index.css` — all animations used by the component system:

```css
/* Live indicator ping */
@keyframes live-ping {
  75%, 100% { transform: scale(2.2); opacity: 0; }
}

/* Severity chip pulse (for active/live items) */
@keyframes chip-ping {
  75%, 100% { transform: scale(2); opacity: 0; }
}

/* Gauge fill on mount */
.gauge-arc {
  transition: stroke-dashoffset 1.2s cubic-bezier(0.4, 0, 0.2, 1);
}

/* Gauge glow pulse — high severity */
@keyframes gauge-high {
  0%, 100% { filter: drop-shadow(0 0 6px rgba(229,168,50,0.5)); }
  50%       { filter: drop-shadow(0 0 14px rgba(229,168,50,0.9)); }
}

/* Gauge glow pulse — critical */
@keyframes gauge-critical {
  0%, 100% { filter: drop-shadow(0 0 6px rgba(239,68,68,0.5)); }
  50%       { filter: drop-shadow(0 0 18px rgba(239,68,68,0.95)); }
}

.gauge-high     { animation: gauge-high     4s ease-in-out infinite; }
.gauge-critical { animation: gauge-critical 2s ease-in-out infinite; }

/* Page transition */
@keyframes page-enter {
  from { opacity: 0; transform: translateY(6px); filter: blur(3px); }
  to   { opacity: 1; transform: translateY(0);   filter: blur(0);   }
}
.page-enter { animation: page-enter 0.22s cubic-bezier(0.25, 0.46, 0.45, 0.94) forwards; }
```

---

## TYPOGRAPHY STANDARD

```
Primary headings:   font-bold text-white/92          — names, page titles
Stat numbers:       font-black font-mono text-[accent] — GlowNumber component
Section labels:     font-bold font-mono text-white/45  tracking-[0.20em] uppercase text-[9px]
Body text:          font-normal text-white/70          text-sm
Secondary text:     font-normal text-white/50          text-xs
Metadata:           font-mono text-white/30            text-[10px]
Timestamps:         font-mono text-white/28            text-[10px]

NEVER use:          text-white/20 or below on readable content
                    Inter, Roboto, Arial as the display font
                    opacity below /25 on any interactive element
```

---

## No inline scripts (CSP, 2026-12)

`script-src` is `'self' https://static.cloudflareinsights.com` (+ Turnstile: on `/`, `/scan`, `/assess` for Worker
responses; every static marketing page via `_headers` `/*`; never `/ops/*` or `/tenant/*`) on every page we serve: no `'unsafe-inline'`, no
`'unsafe-eval'`, no `on*=` attributes, no `javascript:` URLs. (`style-src`
still has `'unsafe-inline'` for `style=""` attributes; out of scope here.)
JSON-LD / `application/json` data blocks are not executed and stay inline.

- **ops / tenant**: the no-flash appearance bootstrap stays inline in
  `index.html` source (dev + tests), but the `appearanceHtml()` Vite plugin
  writes it to `assets/appearance-boot-<hash>.js` at build and swaps in a
  blocking `<script src>` (still before first paint). The build fails if any
  inline script or handler is left.
- **marketing (Astro)**: write `<script>` / `is:inline` normally.
  `scripts/externalize-inline-scripts.mjs` (part of `build` and `build:ci`)
  moves every inline script to `/_astro/inline-<hash>.js` and fails the build on
  any remaining inline script, `on*=` handler or `javascript:` URL. Use
  `addEventListener`, never `onclick=`.
- **Worker-rendered pages** (`templates/*.ts`: privacy, terms, status, incidents,
  404, magic-link): put the code in `packages/averrow-worker/public/js/<name>.js`
  and load it with `<script src="/js/<name>.js">`. No `${}` interpolation into
  scripts; pass data via a JSON data block (see `status-labels` in
  `templates/status.ts`) and bind events with `data-action` + a delegated listener.
- `test/csp-no-inline-script.test.ts` pins all of the above. If a script truly
  cannot be external, add its `'sha256-…'` (`cspHash()` in
  `packages/shared/scripts/inline-scripts.mjs`) to `buildContentSecurityPolicy`
  AND `public/_headers`, with a test that recomputes the hash from the source,
  rather than re-adding `'unsafe-inline'`.
- **Known, accepted violation (owner decision 2026-12-01):** every production
  HTML page logs ONE blocked inline script, `window.__CF$cv$params=…`. It is
  Cloudflare's JavaScript Detections (Bot Fight Mode), injected at the edge,
  so it is not in the repo and never shows in local `wrangler dev` tests. Its
  body changes per request, so no hash can allow it; Cloudflare only stamps it
  with a nonce taken from a per-request CSP header, which static `_headers`
  pages cannot carry. Effect: Cloudflare loses that one bot-scoring signal;
  visitors are not blocked and nothing on our pages breaks. Do NOT re-add
  `'unsafe-inline'` to silence it. Options if this ever matters: turn JS
  Detections off (Super Bot Fight Mode / Enterprise only), or serve the app
  shells through the Worker with a per-request nonce. When checking CSP on
  production, ignore exactly this violation and treat any other as a regression.

## Appearance & theme model (facelift 2026-11)

**Status: LIVE DEFAULT since v4.8.0 (P3-6, 2026-11-07).** Every ops and tenant user gets indigo on graphite, Geist, the R3 logo, the motion kit and Settings → Appearance. Decisions: `docs/brand/BRAND_BRIEF.md` §8–§11. Palettes: `docs/brand/palettes/` (`indigo.css`, `violet.css`, `mono.css`, `lime.css`). Logo: `docs/brand/logo/`.

**The switch: `FACELIFT`** (`packages/shared/src/theme/appearanceDefaults.ts`, now `true`). Everything derives from it through `appearanceFlags(facelift)`:

| | `FACELIFT = true` (shipped) | `FACELIFT = false` (revert) |
|---|---|---|
| `DEFAULT_ACCENT` / `DEFAULT_BASE` | `indigo` / `graphite` | `null` / `null` (no attributes = legacy amber look) |
| `APPEARANCE_PICKER_ENABLED` | `true`: Settings → Appearance listed; account accent/base hydrated | `false`: section hidden, route redirects to Profile, account accent/base ignored |
| `index.html` (both apps) | bootstrap defaults `'indigo'`/`'graphite'`; `theme-color` `#0a0b0e`; Geist sans + mono `<link rel="preload">`; Google Fonts link dropped | bootstrap defaults `null`; `theme-color` `#060A14`; no preloads; Google Fonts (Plus Jakarta Sans / JetBrains Mono) |
| ops PWA `manifest.json` | `theme_color` / `background_color` `#0a0b0e` (build fails if either key is missing) | untouched (`#060A14`) |
| ops `<body>` | `style="background-color: var(--bg-page); color: var(--text-primary)"` (pre-mount / overscroll follow mode and base) | `class="bg-cockpit text-parchment"` (`#080E18`) |

`index.html` is generated, not hand-kept: the source carries `__APPEARANCE_ACCENTS__`, `__APPEARANCE_BASES__`, `__APPEARANCE_DEFAULT_ACCENT__`, `__APPEARANCE_DEFAULT_BASE__` and `__APPEARANCE_THEME_COLOR__` markers that the shared Vite plugin `appearanceHtml()` (`packages/shared/scripts/appearance-html.ts`, wired in both `vite.config.ts`) fills. Font preload hrefs are read from the build bundle (Vite's hashed asset names), build only; a missing marker, Google Fonts line or font fails the build. `appearanceDrift.test.ts` runs the transform for both values and executes the generated bootstrap.

**Attributes on `<html>`**

| Attribute | Values | localStorage key |
|---|---|---|
| `data-theme` | `dark` \| `light` (resolved) | `averrow-theme` stores `auto` \| `dark` \| `light`; `auto` is shown as "System" |
| `data-accent` | `indigo` \| `violet` \| `mono` \| `lime` | `averrow-accent` |
| `data-base` | `graphite` \| `navy` (dark mode only) | `averrow-base` |

Nothing stored (or an invalid value) = the default: the attribute is set to `DEFAULT_ACCENT` / `DEFAULT_BASE` and storage stays empty, so a user follows a future default change. There is **no "legacy" value**: the amber look is not user-selectable (owner decision). `setAccent(null)` / `setBase(null)` return to the default.

**Token layers**
- L0 neutrals: base x mode. L1 accent: accent x mode. Both generated into `theme/appearance.css` by `packages/shared/scripts/gen-appearance.mjs` (never hand-edit; a drift test re-runs it).
- L2 semantic tokens, which components use:
  - `--primary`, `--primary-hover`, `--primary-pressed`, `--primary-ink` (text on a primary fill), `--primary-text` (AA primary-coloured text), `--primary-tint`, `--primary-tint-strong`, `--primary-border`, `--focus-ring`, `--link`, `--link-hover`, `--selection-bg`.
  - `--primary-glow`: the primary glow (Card `active`, live indicators). A literal per scope, not an alias, so scoped overrides (e.g. `.shell-v4`) reach it.
  - `--primary-as-text`, `--primary-focus`, `--metric-accent`: aliases for sites that used to paint raw `--amber`. Under an accent they map to `--primary-text`, `--focus-ring` and `--text-tertiary` (a plain metric tile is data, not a primary action).
  - `--primary-rim`: the hairline rim (login card top edge) = `--primary-border`.
  - `--status-warn` (= `--sev-medium`; `--sev-medium-text` in light mode, so status text clears AA on white), `--healthy`, `--tag-nexus`. Lime remaps `--healthy` to emerald; Violet remaps `--tag-nexus`.
- `--amber` is a **status colour only** (warning / medium); never a primary / CTA / nav / active colour.
- **Token reader** (`theme/tokenReader.ts`, `@averrow/shared/theme`): canvas / WebGL code cannot use `var()`. `readToken`, `readTokenRgba(name, alpha?)` and `useTokenColors(names)` return the resolved colour and re-read on any `data-theme` / `data-accent` / `data-base` change (`useAppearanceVersion`, `subscribeAppearance`). Colour tokens only; reads the `:root` value.

**Decorative vs status amber (P3-6 review):** a tile, chip or link that was amber only because amber was the primary now uses the primary: IconTile tone `primary` (`--primary` / `--primary-text`, i.e. amber in the legacy look; Profile section, its Theme / Time zone rows, the staff-view toggle), the threats table's active chip / sort header / links / primary pager / open-row icon (`:root[data-accent]` overrides in `threats-table.css`), the login page's Google button, letter tile, tagline and magic-link controls (`--btn-primary-*` with the legacy amber as `var()` fallback). The `Super admin` / `Admin` role badge is neutral with `FACELIFT` on (`roleBadgeProps`; amber `medium` when reverted). Tiles and pills that signal a warning keep `amber`. The v4 shell's top wash follows `--primary` under an accent (legacy red wash otherwise), and light-mode cards in the shell use a soft ink `--card-shadow` (`averrow-ops/src/index.css`).

**Surfaces:** ops and tenant have Settings → Appearance (accent, background; ops `/settings/appearance`, tenant `/account/appearance`, shared `AppearanceSettings`); mode (Dark / Light / System) stays in Profile. Marketing has dark/light only and is always indigo/graphite.

**Type** (`theme/type.css`): Geist + Geist Mono, self-hosted (OFL, latin subset, variable woff2 per family and style). The `'Geist'` / `'Geist Mono'` families are named only under `:root[data-accent]` (`--font-sans` / `--font-mono`, with Plus Jakarta Sans / JetBrains Mono as fallback names only), so the revert loads no Geist. Scale tokens `--type-{display,h1,h2,body,small,label,mono}-{size,lh,weight,tracking}`, Tailwind `text-type-*`. Sentence-case sans labels at 12px or larger; mono only for facts (IDs, domains, ASNs, timestamps, counts); tabular numerals; `calt`/`liga` off in mono.

**Motion** (`theme/motion.css` + `@averrow/shared/ui` motion kit, `ui/motion/`): M1 120 / 160 / 200 ms (`--motion-fast|base|slow`) on ease-standard, critically damped `linear()` springs (`--ease-spring`, never overshoot on data); 500 ms is retired (`--dur-slower` collapses to 200 ms). The four Kinetic moves: critical-alert edge scan-line + `useArrivalFlash`, gliding nav indicator (`NavIndicator` / `useGlideIndicator`), tab underline morph, ~24 px page slide (`usePageSlide`). Every rule and hook is gated on `data-accent` and has a reduced-motion version (opacity only; `html[data-motion="reduce"]` simulates it on the staff `/kit` gallery).

**Logo:** R3 mark; tile `#121B31`, radius 7/32, no rim; the sidebar lockup omits the tagline (it stays on login and marketing). Components: `AverrowMark` (tile / `tile={false}` bare) and `AverrowLockup` from `@averrow/shared/ui` (`ui/brand/`). Swap sites render the legacy logo AND the R3 one and toggle with `LOGO_LEGACY_CLASS` (`av-logo-legacy`), `LOGO_R3_CLASS` (`av-logo-r3`, inline-flex) and `LOGO_R3_BLOCK_CLASS` (`av-logo-r3-block`) — rules at the end of `tokens.css`: with an accent (always, since the flip) only R3 shows; with `FACELIFT = false` only the legacy logo.

**Account sync:** accent and background are saved on the account (`users.accent_preference` / `base_preference`, migration 0317, `PATCH /api/profile`), alongside light/dark (`theme_preference`), and hydrated from `/api/auth/me` once per signed-in user by the shared `AuthProvider` (`hydrateAppearanceFromAccount`; server wins, localStorage stays the no-flash cache; a field picked locally or with a save in flight is left alone; every sign-out path resets it). Saves are serialized per field; a failed save reverts to the last value the server confirmed (from `/me` or a successful save), or keeps the pick when none is known yet. Self-avatars follow `--primary` (`SELF_AVATAR_COLOR`).

---

## HOW TO APPLY THIS IN CLAUDE CODE SESSIONS

Every future UI session starts with:

```bash
cat packages/averrow-ops/src/design-system/components/index.ts
cat packages/shared/src/ui/Badge.tsx
cat packages/shared/src/ui/Avatar.tsx
cat packages/shared/src/ui/Card.tsx
cat packages/averrow-ops/src/components/ui/Button.tsx
```

Then the prompt says:
"Use the Averrow UI Standard. Every card is a Card variant.
Every entity avatar is the shared Avatar. Every button is Button.
No flat backgrounds. No rgba() fills without the 5 depth rules."

---

## WHAT GETS REBUILT NEXT

Phase 6 per-screen redesign order (see `docs/brand/BRAND_BRIEF.md` §12):

1. ~~**Shell**~~ — done (#1909, 2026-11-08): sidebar, top bar, command palette, theme button
2. **Overview** (`features/home/OverviewV4.tsx`) — next
3. **Alerts / Threats** — table rows, filter chips, detail cards
4. **Tenant dashboard**
5. **Login** (FarmTrack parity stays suspended)
6. **Observatory controls**

Each screen gets its own Claude Code session.
Each session reads this document before writing a single line.
