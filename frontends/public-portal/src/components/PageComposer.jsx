// PageComposer renders a page from the industry config.
//
// Modules resolve a component key from, in order: `type`, `template`, `id`.
// `template` is the industry-config-schema's own name for this field (see
// docs/industry-config.schema.json and every values-*.yaml industry overlay,
// which use `template:` pervasively, e.g. `{ id: fleet-map, template:
// entity-map, entityType: journey }`) -- checking it here (not just `type`)
// is what makes those configs actually render instead of showing "Unknown
// component" for every templated module.
//
//   config.pages[pageId].modules = [
//     { type: 'weather', position: 'top', location: 'Meridian Airport' },
//     { id: 'fleet-map', template: 'entity-map', entityType: 'journey' },
//   ]
//
//   Legacy format (config.home.<pageId>):
//     config.home.public = [
//       { id: 'weather', location: 'Meridian Airport' },
//       { id: 'news-ticker', headlines: ['Flight 123 On Time'] },
//     ]
//
// The resolved key is looked up in COMPONENT_REGISTRY to get the React
// component. The module object is spread as props (minus the identifier
// keys and `position`), plus the full `config` for branding/terminology.
//
// `position` controls layout:
//   - 'top' / undefined: standard grid cell (1/2 on md+)
//   - 'main': standard grid cell
//   - 'full': spans both columns (col-span-2)
//   - 'sidebar': rendered in a sidebar slot (currently treated as standard cell)
//
// `{ id, template: 'stack', modules: [...] }` stacks its child modules in one
// cell (same column, directly below each other); give the stack the position.
//
// Unknown component types render an inline warning. Missing pages render an
// error message.

import { COMPONENT_REGISTRY } from '../config/componentRegistry'

export default function PageComposer({ pageId, config }) {
  // Resolve modules: try new format (config.pages) first, fall back to legacy
  // format (config.home[pageId]), then empty array.
  const page = config?.pages?.[pageId]
  const modules = page?.modules
    || (config?.home?.[pageId])
    || []

  if (modules.length === 0) {
    return (
      <div className="p-6 text-slate-400 bg-slate-50 border border-slate-200 rounded-xl text-center">
        No modules configured for this page
      </div>
    )
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {modules.map((module, index) => {
        const isFullWidth = typeof module === 'object' && module !== null &&
          (module.position === 'full' || module.position === 'sidebar')
        return (
          <div key={`${moduleKey(module) || 'unknown'}-${index}`} className={isFullWidth ? 'md:col-span-2' : ''}>
            {renderModule(module, config)}
          </div>
        )
      })}
    </div>
  )
}

// A module is either a bare string (static module id, e.g. "quick-actions")
// or an object. Check `type`, `template` (the schema's own field name),
// then `id` -- but only after confirming it's an object, since strings have
// no such properties and would otherwise always resolve to undefined.
function moduleKey(module) {
  if (typeof module === 'string') return module
  return module ? (module.type || module.template || module.id) : undefined
}

function renderModule(module, config) {
  const isStringModule = typeof module === 'string'
  const componentKey = moduleKey(module)

  // `stack`: its `modules` render top-to-bottom inside ONE grid cell, so a
  // module can sit directly under another in the same column (the grid flows
  // row by row, so a plain next module would start a new row in the other
  // column). Handled here rather than in the registry to avoid an import cycle.
  if (componentKey === 'stack' && !isStringModule) {
    const children = Array.isArray(module.modules) ? module.modules : []
    return (
      <div className="flex flex-col gap-4">
        {children.map((child, i) => (
          <div key={`${moduleKey(child) || 'unknown'}-${i}`}>{renderModule(child, config)}</div>
        ))}
      </div>
    )
  }

  const Component = componentKey ? COMPONENT_REGISTRY[componentKey] : undefined
  if (!Component) {
    return (
      <div className="p-4 text-amber-700 bg-amber-50 border border-amber-200 rounded-xl text-sm">
        Unknown component: <code className="font-mono">{componentKey || '(none)'}</code>
      </div>
    )
  }

  // Strip layout-only/identifier keys before passing to the component --
  // `id` is kept when it's the sole identifier (legacy format), but once
  // `template` is present `id` is the module's own instance name (e.g.
  // "fleet-map"), not a component key, so it must not leak through as a prop.
  const { type: _type, template: _template, id: _id, position: _position, ...moduleProps } =
    isStringModule ? {} : module

  return <Component {...moduleProps} config={config} />
}
