// Generic "background image + moving sprites" map, decorated entirely via
// props/config — the shared component behind City's transit map and Airport's
// airfield map (and any future industry's map: parts on an assembly line,
// fans filing into gates, whatever). Pure presentational: no data-fetching, no
// internal setInterval tick. Position for each sprite comes from the backend
// (movement-service computes+persists it) — this component just renders the
// coordinate it's given and lets a CSS transition handle the visual glide
// between polls, the same way the old TransitPanel always trusted backend
// state rather than inventing client-side timing.
//
// Duplicated into ops-dashboard's tree too (see that copy) — this repo has no
// shared build/workspace tooling between the two SPAs (ConfigContext.jsx/
// defaults.js are already hand-duplicated the same way), so this follows the
// established convention rather than introducing one mid-initiative.
export default function EntityMap({
  viewBox = '0 0 1000 600',
  background,
  guides = [],
  waypoints = [],
  sprites = [],
  transitionMs = 1600,
  legend = [],
  emptyMessage,
}) {
  const hasContent = sprites.length > 0

  return (
    <div className="relative w-full">
      <svg viewBox={viewBox} className="w-full h-auto" role="img">
        <Background background={background} />
        {guides.map((g) => (
          <Guide key={g.id} guide={g} />
        ))}
        {waypoints.map((w) => (
          <circle key={w.id} cx={w.x} cy={w.y} r={4} fill={w.color || '#94a3b8'} />
        ))}
        {sprites.map((s) => (
          <g key={s.id}>
            <PathTrace sprite={s} transitionMs={transitionMs} />
            <Sprite sprite={s} transitionMs={transitionMs} />
          </g>
        ))}
      </svg>
      {!hasContent && emptyMessage && (
        <p className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">
          {emptyMessage}
        </p>
      )}
      {legend.length > 0 && (
        <div className="flex flex-wrap gap-4 mt-3">
          {legend.map((l, i) => (
            <span key={i} className="flex items-center gap-1.5 text-xs text-slate-500">
              <span
                className="inline-block w-2.5 h-2.5 rounded-full"
                style={{ background: l.color }}
              />
              {l.glyph && <span>{l.glyph}</span>}
              {l.label}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

// The route still AHEAD of a sprite in its current state: from where it is now
// through the remaining waypoints. `path` is the state's whole waypoint list
// (flat [x0,y0,x1,y1,...] from movement-service), so drawing all of it ran a line
// back to the leg's start -- every ship crossing the Pacific trailed a line back
// to Shanghai. Points already passed are dropped, and a sprite at the end of its
// leg (or on a single-point state) draws nothing.
export function remainingPath(coordinate, path) {
  if (!coordinate || !Array.isArray(path) || path.length < 4) return []
  const pts = []
  for (let i = 0; i + 1 < path.length; i += 2) pts.push({ x: path[i], y: path[i + 1] })

  // Which segment is the sprite on? The one whose closest point is nearest it
  // (it is interpolated along the polyline, so that's the one it sits on).
  let best = 0
  let bestDist = Infinity
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distToSegment(coordinate, pts[i], pts[i + 1])
    if (d < bestDist) { bestDist = d; best = i }
  }
  const ahead = pts.slice(best + 1)
  const end = ahead[ahead.length - 1]
  if (!end || (ahead.length === 1 && Math.hypot(end.x - coordinate.x, end.y - coordinate.y) < 1)) return []
  return ahead
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

function PathTrace({ sprite, transitionMs }) {
  const { coordinate } = sprite
  const ahead = remainingPath(coordinate, sprite.path)
  if (ahead.length === 0) return null

  const d = `M ${coordinate.x} ${coordinate.y} ` + ahead.map((p) => `L ${p.x} ${p.y}`).join(' ')

  return (
    <path
      d={d}
      fill="none"
      stroke={sprite.color}
      strokeWidth="1.5"
      strokeOpacity="0.3"
      strokeDasharray="4 4"
      style={{ transition: `all ${transitionMs}ms ease-in-out` }}
    />
  )
}

function Background({ background }) {
  if (!background || background.kind === 'none') return null
  if (background.kind === 'image') {
    return <image href={background.src} x="0" y="0" width="100%" height="100%"
                  preserveAspectRatio="xMidYMid slice" />
  }
  if (background.kind === 'shapes') {
    return (
      <>
        {(background.shapes || []).map((shape, i) => <Shape key={i} shape={shape} />)}
      </>
    )
  }
  // 'preset' backgrounds (e.g. a bundled airfield/transit-blank diagram) are
  // resolved by the caller into 'shapes' before reaching this component --
  // EntityMap itself only knows the four primitive kinds above, so a new
  // preset never requires touching this file.
  return null
}

function Shape({ shape }) {
  const { type, text: textContent, ...attrs } = shape
  if (type === 'rect') return <rect {...attrs} />
  if (type === 'line') return <line {...attrs} />
  if (type === 'circle') return <circle {...attrs} />
  if (type === 'text') return <text {...attrs}>{textContent}</text>
  return null
}

// Straight polyline through an ordered list of waypoints — schematic transit-map
// style where each segment reads clearly, without decorative curves.
function Guide({ guide }) {
  const pts = guide.waypoints || []
  if (pts.length < 2) return null
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ')
  return (
    <path
      d={d}
      fill="none"
      stroke={guide.color || '#94a3b8'}
      strokeWidth={guide.width || 3}
      strokeDasharray={guide.dash}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  )
}

// One moving entity. `glyph` absent -> a plain colored dot + pulsing halo
// (preserves TransitPanel's exact look); `glyph` present -> an emoji/unicode
// character via <text> (satisfies "sprites are emoji/glyph only" for now).
// Position glides via a CSS transform transition -- no client-invented tick.
function Sprite({ sprite, transitionMs }) {
  const { coordinate, glyph, color = '#0C447C', rotation = 0, label } = sprite
  const style = {
    transform: `translate(${coordinate.x}px, ${coordinate.y}px)`,
    transition: `transform ${transitionMs}ms ease-in-out`,
  }
  return (
    <g style={style}>
      {glyph ? (
        <text
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={20}
          transform={rotation ? `rotate(${rotation})` : undefined}
        >
          {glyph}
        </text>
      ) : (
        <>
          <circle r={10} fill={color} opacity={0.25}>
            <animate attributeName="r" values="8;14;8" dur="2s" repeatCount="indefinite" />
            <animate attributeName="opacity" values="0.35;0.05;0.35" dur="2s" repeatCount="indefinite" />
          </circle>
          <circle r={6} fill={color} stroke="white" strokeWidth={2} />
        </>
      )}
      {label && (
        <text y={-14} textAnchor="middle" fontSize={11} fill="#334155">
          {label}
        </text>
      )}
    </g>
  )
}
