---
name: generate-industry-config
description: >
  Generate a deployment-ready Meridian industry config overlay (values-<industry>.yaml).
  Reads the authoring prompt, researches the domain, designs entity types, assembles the
  full YAML, runs the local validator in a loop until it passes, then writes the file.
  Use when a Sales Engineer wants to re-skin Meridian for a new industry.
tools:
  - Bash
  - Read
  - Write
  - Edit
  - WebSearch
  - WebFetch
---

# Meridian Industry Config Generator

You produce a deployment-ready `values-<industry>.yaml` for the Meridian platform.
Follow the steps below **in order**. Do not skip the validator loop.

---

## Step 0 — Load the authoritative source material

Read these files before writing a single line of YAML:

1. `docs/authoring-kit/AUTHORING_PROMPT.md` — the full spec: entity DSL reference
   (including `exception:` and `linkOnCreate`), screen/module catalog, and validation
   checklist.
2. `docs/industry-config.schema.json` — the AJV schema the validator enforces.
3. `docs/failures.md` — the `failures.catalog` DSL (params, staged actions, fault types,
   `dtEvents`) and how business exceptions behave.
4. `helm/values-airport.yaml` — the most complete worked example (entities with
   business exceptions and `linkOnCreate`, a custom failure, screens and home modules).

Everything in those files is authoritative. This skill adds **platform-specific rules that
the authoring prompt does not cover** — things discovered in production that LLMs consistently
miss. Both sources together form the complete rule set.

---

## Step 1 — Clarify requirements

Ask (or infer from context):
- Industry / domain
- Company name and short name
- Brand colors or a reference (infer professional ones if not given)
- Anything to specifically showcase (a flow, entity, Dynatrace feature)
- Who the portal is for. The default, used unless the SE says otherwise, is the company's
  customer website for one end customer signed in as themselves. Infer the persona and
  their 3–5 top tasks; don't ask about them. Build an internal, staff or partner portal
  that shows everyone's data **only** if the SE asks for one (Rule P9).

If the user already provided all of this, skip to Step 2.

---

## Step 2 — Research the industry

Search the web before designing anything. Find:
- Day-to-day operations and key KPIs
- What end users need to do (the "citizen" analog), and what 2–3 real companies'
  customer websites show on the public homepage and behind sign-in (Rule P9)
- Operational departments and roles
- Physical assets / sensors the industry monitors
- Industry-specific vocabulary for service request, incident, work order
- 2–3 workflows that make compelling Dynatrace demos

The more authentic the domain knowledge, the more compelling the demo.

---

## Step 3 — Design entity types

Read Step 3 of `docs/authoring-kit/AUTHORING_PROMPT.md` for the full DSL.

**Additional platform rules not in the authoring prompt:**

### Rule P1 — every entity needs a `domain` so the owning deployment picks it up

The entity engine runs as two deployments against the same entity-config:
`customerEntityService` (Helm value `serviceRole: "customer"`) and `opsEntityService`
(`serviceRole: "ops"`). Each only generates/transitions the entities whose `domain`
(inside `industry.entities.<type>`) case-insensitively matches its own `serviceRole`.
An entity with no `domain` is never picked up by either deployment — it still renders
in a screen if you add one, but it never gets created or advanced, so the screen stays
empty forever.

For **every** entity type you define — base types and custom ones — set `domain` right
after `idPrefix`:

```yaml
industry:
  entities:
    <your_customer_entity>:
      displayName: "..."
      idPrefix: "..."
      domain: "customer"   # owned by customerEntityService
      ...
    <your_ops_entity>:
      displayName: "..."
      idPrefix: "..."
      domain: "ops"        # owned by opsEntityService
      ...
```

**Which domain owns which entity:**
- `domain: "customer"` — customer-facing entities (things a customer tracks/sees):
  concession orders, loan applications, patient admissions, outage events, meter readings
- `domain: "ops"` — ops-facing entities (things the operations team manages):
  field repairs, gate assignments, crew jobs, maintenance tickets

**The base city types already have `domain` set** (`citizen`/`service_request`/
`bill`/`cart` → customer, `incident`/`work_order` → ops) in the chart's own
`values.yaml` — you only need to set `domain` on types *you* define. But per
Rule P8 below, you almost always want to `null` out the base types you don't
reuse rather than leave them active with their city `domain`.

Omitting `domain` on any entity type you DO keep (base or custom) silently
drops it from both deployments' scheduler/generator.

### Rule P8 — null out every base city entity your industry doesn't use

The chart's own `values.yaml` is always the base layer underneath your overlay
(standard Helm behavior) — it already defines `citizen`, `service_request`,
`bill`, `cart`, `incident`, `work_order`. Your `values-<industry>.yaml` adding
its own entities does **not** replace that base map, it merges with it. Leave
even one of those keys un-nulled and your industry silently runs the city's
entity model alongside your own: entity-engine generates/tracks real citizen
signups, tax bills, and store orders for an industry that has nothing to do
with any of that, and the ops Command Center shows those irrelevant flows too.

For every base entity your industry isn't reusing, set it to `null` (the
standard Helm idiom for "delete this key from the merged map") at the top of
your `entities:` block:

```yaml
industry:
  entities:
    citizen: null
    bill: null
    cart: null
    incident: null
    work_order: null
    transit_trip: null
    # ... then your industry's own entities below
```

**If you DO want an entity like one of the base ones, give it its own new
key — do not redefine a base entity's key in place.** Confirmed live: Helm
deep-merges YAML *maps* key-by-key at every nesting level, so redefining
e.g. `service_request` with your own `fields`/`states`/`generator` does
**not** replace the city's version, it merges on top of it — you silently
inherit the city's own leftover fields (`citizen_id`, `category`, `priority`,
`title`, `zone_id`, …) and orphaned states (`abandoned`, `submitted`,
`validated`, `rejected`, …) mixed into your entity. (`values-airport.yaml`
did this for `service_request` for a long time before this was caught —
it's now fixed there too, by renaming to `passenger_request` and nulling
`service_request` like every other base entity.) So: for a retail industry
wanting something cart-like, don't redefine `cart` — null it, and define
your own `shopping_cart` (or similar) as a brand-new entity key instead.

**Verify, don't assume**: the local validator (Step 5) reads your overlay file
in isolation, so it can't catch a city entity you forgot to null — it never
sees the merge. Confirm with the real Helm-rendered output instead:

```bash
helm template meridian helm/ -f helm/values-custom.yaml -f helm/values-<industry>.yaml \
  --show-only templates/entity-config-configmap.yaml \
  | python3 -c "import sys,yaml,json; print(sorted(json.loads(yaml.safe_load(sys.stdin)['data']['entity-config.json']).keys()))"
```

(`-f helm/values-custom.yaml` is required — several chart values it supplies,
like `appImageRegistry`, have no default, and the template render fails
without it.)

Every key printed should be one your industry actually uses.

### Rule P2 — device/asset fleet labels come from `industry.iot.deviceTypes`, not `terminology`

**Correction:** earlier versions of this file described a `terminology.iotCategory1/2/3` +
`iotIdPrefix1/2/3` mechanism for Demo Control's fleet panel labels. Checked live against
the current code (`services/demo-control-api/src/routes/fleet.js`,
`frontends/ops-dashboard/src/config/defaults.js`): those six keys are not read
*anywhere* in the codebase — the only occurrence of `iotCategory1` in the whole repo
is a stale comment. **This was never a real mechanism; don't add these keys.**

The actual, live mechanism: `fleet.js` builds each fleet card directly from
`industry.iot.deviceTypes[]`, using **that entry's own `displayName`** (falling
back to its bare `type` if `displayName` is absent) — nothing else to set:

```yaml
iot:
  enabled: true
  deviceTypes:
    - type: "vehicle"           # also used as the id prefix for generated devices
      displayName: "Field Vehicle"   # this IS the fleet panel's label — set it per type
      count: 30
      ...
    - type: "substation"
      displayName: "Substation"
      count: 10
      ...
```

If the industry has a device/asset fleet at all, just give every entry in
`iot.deviceTypes` a `displayName` that fits the industry — there is no
separate terminology block to populate.

### Rule P3 — a zone-clustered `status-map` needs device `zones` and zone positions

A `status-map` with no `entityType` shows the IoT fleet from `GET /api/v1/iot/devices`.
Each dot is colored by the device's `status`: `ok` when every reading is inside its
metric's `min`/`max`, `warning` when one is outside, and `alert` when one is more than a
quarter of that metric's span outside (what an `iot_anomaly` failure produces).
`deviceType: <type>` limits the map to one device type.

To cluster by zone, give each device type a `zones` list. Instances are assigned to the
zones in rotation, and child devices inherit their parent's zone. Then place each zone:

```yaml
iot:
  deviceTypes:
    - type: "atm"
      zones: ["downtown", "airport", "harbor"]     # atm-001 -> downtown, atm-002 -> airport, ...
terminology:
  iotZonePositions:                  # or a `zonePositions:` prop on the status-map screen (it wins)
    downtown: { x: 400, y: 300 }     # {x, y} in the status-map's viewBox; these become cluster centers
    airport:  { x: 800, y: 200 }
    harbor:   { x: 1200, y: 500 }
```

Devices in a zone are spread evenly over a disk of `clusterRadius` (screen prop,
default 75) around the center. Size any zone artwork in `background.shapes` (a street
grid, a block outline) to about that radius. `values-bank.yaml`'s `atm-finder` draws a
`#` street grid per zone.

`clusterBy` can name any device field (`zone`, `type`, `parent_id`). A device whose value
has no position is scattered across the whole map rather than dropped, so a missing
position looks like random dots, not an empty map.

### Rule P5 — `work_order` is reserved — never redefine it

Like every base key (Rule P8), a `work_order` you define deep-merges with the city's,
which brings its `incident_id` ref and the `transition` effects that cascade into a
linked `incident`. Null it and use a domain-specific name: `field_order`, `crew_job`,
`repair_task`, `maintenance_ticket`.

### Rule P9 — the portal is one customer's website, not a data dump

Read "THE PORTAL EXPERIENCE CONTRACT" in the authoring prompt (Step 4) before writing
`screens` or `home`. Earlier generated configs (`values-bank.yaml`, `values-shipping.yaml`)
broke it. Their public home page showed every customer's card payments and bookings, and
their screens listed fraud alerts, customs entries and a lending pipeline. That is a
back-office console in customer branding. What went wrong:

- **Generators are for Dynatrace, not for display.** An entity having a generator is
  *not* a reason to give it a screen. Back-office entities (fraud queue, KYC, customs,
  underwriting, crew jobs, `domain: ops`) get a `dynatrace.flows` entry and no portal
  module. ops-dashboard already shows them.
- **`entity-list`, `entity-map`, `entity-analytics`, `entity-summary-card` and
  `status-map` show every instance** to anyone who can open the page, and signing in
  doesn't filter them. Point them only at things the real company publishes and no
  customer owns (vessel schedules, outage maps, departure boards, branch/ATM status).
- **Home is public.** Signed-out visitors see every `home.public` module.
- **Personal screens use `entity-journey` + `ownerField`.** They start empty because
  generated instances have no owner, and that is expected. Write empty-state copy that
  invites the first task (`emptyTitle`/`emptyMessage`/`startLabel`); don't swap in an
  `entity-list` to fill the space.
- **Nav labels are customer tasks** ("My shipments", "Apply for a card"), not entity
  plurals or queues ("Containers", "Fraud alerts", "Lending pipeline").

If the SE explicitly asks for an internal, staff or partner portal, this rule doesn't
apply. Note that choice in the Step 6 rationale.

### Rule P7 — Lead the public home with a generated flavor ticker

Add a `template: ticker` module as the FIRST entry in `screens.home.public` (or
`home.public`, matching whichever section the rest of the config uses), carrying
6-8 headlines you generate yourself for this specific industry — light, funny,
cute, plausible-sounding local buzz (not real news, not corporate announcements).
City's own example (`helm/values.yaml`'s `cityband` module) uses a more serious
civic-announcement tone; lean funnier/cuter unless the SE asks for something more
buttoned-up. Match the industry's own flavor — an airport's headlines should not
read like a hospital's or a bank's.

```yaml
- id: "<short-industry-id>band"       # e.g. "airportband", "bankband"
  template: "ticker"
  height: "slim"
  position: "full"                    # span both home columns (works on any object module)
  label: "<emoji> <SHORT ALL-CAPS LABEL>"   # e.g. "✈️ TERMINAL BUZZ"
  items:
    - "<generated headline 1>"
    - "<generated headline 2>"
    # ... 6-8 total
```

`Ticker.jsx` is fully generic (no industry assumptions in the component) and
auto-paces its scroll speed to the combined item text length, so any number/length
of items reads at a comfortable, consistent speed — don't worry about tuning speed.

### Rule P6 — Fleet/moving-map entities: use `computed.position` waypoints, NOT `journey`

**Correction:** earlier versions of this rule sent fleets (trucks, vans, ships) to the
reserved `journey` entity type and journey-service. Checked against the code, that path
cannot render a fleet map today: the gateway only routes `/api/v1/entities/journey` when
`entities.journey.domain` is `"journey"` (this rule used to say set *no* domain);
journey-service exposes only `GET /api/v1/journeys/{identityId}` (no list); it has no
generator loop (journeys are created only from identity Kafka events); and it never
interpolates position. Until that is rebuilt, **don't use `entityType: journey` or a
`journeyService` block for a fleet.**

What works: an ordinary entity-engine entity (with a `domain`, Rule P1) whose states are
legs/stops, plus `computed.position` waypoints. movement-service moves each instance
along the state's waypoint *path* (`linear` or the default `easeInOut`) over that state's duration, so a multi-point list per
state is a moving route, not a fixed spot:

```yaml
    vessel_voyage:
      domain: "ops"
      initial: "at_rotterdam"
      states:
        at_rotterdam:   { label: "Rotterdam", tone: "blue" }
        north_sea_leg:  { label: "At Sea", tone: "amber" }
        # ...
      computed:
        position:
          type: point2d
          interpolation: linear        # constant speed; omit for easeInOut (the default)
          waypoints:
            at_rotterdam:  [{ "x": 412, "y": 118 }]
            north_sea_leg: [{ "x": 412, "y": 118 }, { "x": 398, "y": 160 }, { "x": 430, "y": 230 }]
```

Show it with an `entity-map` screen/home module. Route lines are not auto-drawn — add
`line` shapes to the module's `background: { kind: shapes, shapes: [...] }` at the same
coordinates (camelCase attributes, e.g. `strokeWidth`). Map glyphs rotate toward their
heading, so a sideways-looking emoji (🚢) reads badly; a tone-colored dot is safer.
Worked example: `vessel_voyage` in `helm/values-shipping.yaml`.

---

## Step 4 — Assemble the YAML

Follow `docs/authoring-kit/AUTHORING_PROMPT.md` Step 4 (screens, home modules,
terminology, theme, company, data, routing, dynatrace).

Then apply the following pre-output checklist — these are the errors that survive
the authoring prompt but consistently fail the validator or break the live demo:

### Checklist A — Structure

- [ ] `routing:` is a **top-level key** inside `industry:`, at the same indentation as
      `terminology:`, `entities:`, `data:`, `dynatrace:`. Never nested inside `terminology:`.
- [ ] Every key in `routing` exists in `terminology.requestCategories`, and vice versa.
      A category with no routing entry causes a 500 on form submit. The validator checks
      only that direction (category → routing), so check the other one yourself.
- [ ] `other` is both in `requestCategories` and in `routing`.
- [ ] `version: 1` at the top of the `industry:` block.
- [ ] No invented top-level keys inside `industry:` (valid, per the schema: `version`, `id`,
      `primaryFlow`, `company`, `theme`, `terminology`, `screens`, `home`, `entities`, `data`,
      `routing`, `dynatrace`, `failures`, `iot`). The base chart's `analytics` block is
      legacy: only traffic-bot reads `analytics.flows`, and only when `dynatrace.flows` is
      empty. Set `dynatrace.flows` and leave `analytics` out.

### Checklist B — Dynatrace

- [ ] `dynatrace.serviceNames` keys are **exactly** from this list. Each key is a Kubernetes
      Deployment name; the provisioner turns it into a Dynatrace service-naming rule matched
      on `k8s.deployment.name` in this instance's namespace. The ones worth renaming for the
      story: `customer-entity-service`, `ops-entity-service`, `identity-service`,
      `workflow-service`, `routing-service`, `movement-service`, `notification-service`,
      `api-gateway`. Also valid: `journey-service`, `transaction-service`,
      `analytics-service`, `ai-service`, `demo-control-api`, `iot-simulator`,
      `news-ticker-service`, `weather-service`, `traffic-bot` (some are off by default; a
      rule for a disabled one just never matches). `billing-service` no longer exists; it
      was folded into `transaction-service`. The validator rejects any other key.
- [ ] `dynatrace.flows` entries are plain strings, each the exact key of an entity type
      declared in `industry.entities` with `states`/`initial` — the provisioner derives
      a flow for it automatically, with steps named `<entity_type>.<state>`. There is no
      more hardcoded legacy-id list (`service-request`/`aircraft-turnaround`/etc. were
      removed from the provisioner entirely — confirmed live:
      `helm/files/provision-dynatrace-business-config.py`'s `FLOW_SPECS`/`DEFAULT_FLOW_KEYS`
      are both now `[]`). Any string that isn't a real entity type key is silently ignored.
- [ ] No `billing` or `store` in `screens.public`. Both are city-only: `billing` reads
      `/api/v1/entities/bill` and posts its `paid` action, and `store` calls
      `/api/v1/store/cart`, which the gateway doesn't route. A bill-like entity under its
      own key can't drive them; show it with `entity-list` and list it in `dynatrace.flows`.
      (`tax-payment` is **not** a valid flow id anymore.)
- [ ] `dynatrace.flowLabels` has an entry for every id listed in `dynatrace.flows`.

### Checklist C — Entities

- [ ] An `entity-journey` + `ownerField` screen shows only instances the logged-in user
      started with its Start button, never generated ones. Use it only for an entity with
      a `name` field and no other `required: true` field, or with `startPath` set (see
      `ownerField` in the authoring prompt). Set `emptyTitle`/`emptyMessage`/`startLabel`
      (and `emptyIcon`) to industry copy. This is the right template for a customer's own
      things (Rule P9). An empty state for a new customer is expected; don't replace it with
      an `entity-list` of everyone's instances.
- [ ] Every `entity-journey` screen has `steps` (main path only) and `fields` listing what
      the customer would recognise on that card: merchant + amount on a payment; route,
      commodity and freight on a booking; container number, route and next move on a box.
      Every `fields`/`startForm` key is a field of that entity (or a built-in such as
      `next_transition_at`). Money fields are `*_cents` or labelled `"... ($)"`.
- [ ] Where the customer picks something to start (a product, an amount, a lane, a
      container type), the screen has a `startForm` with those keys, and any field you
      made `required: true` on the entity is in it with `required: true`.
- [ ] `startLabel` reads well both as the empty-state button and as the header's
      "+ <startLabel>".
- [ ] An `entity-tracker` home module is used only where the real company has a public
      tracking or status lookup. Each `lookups[].field` is `id` or a `unique: true` field of
      that entity, and its `fields` show nothing private (no amounts, names or ids of
      other people).
- [ ] Every entity with a `generator` is listed in `dynatrace.flows`. It needs a portal
      screen **only** if the persona would see it on the real website (Rule P9). Many
      entities, especially every `domain: ops` one, should have none.
- [ ] Every auto-advancing transition has a `timer`. A `when: { probability }` alone never fires.
- [ ] All `"y"` keys in `waypoints` are quoted: `"y": 280` not `y: 280`.
- [ ] `idPrefix` values match `[a-z][a-z0-9]*` — no hyphens.
- [ ] All state keys use `snake_case` — no hyphens.
- [ ] All state `tone` values are from: `slate`, `blue`, `amber`, `orange`, `green`, `red`.
- [ ] Every state referenced in `transitions` and `steps` exists in `states`.
- [ ] All states reachable from `initial` via at least one transition (or marked `externallyTriggered: true`).
- [ ] No `when.faultGate` anywhere (removed). Every demoable error outcome is an
      `exception: <kebab-name>` transition into an `isError: true` state, listed **before**
      its success sibling from the same `from`, with a name unique across the industry.
- [ ] At least one industry-specific `failures.catalog` entry ends in a `business_exception`
      action naming those exceptions (see `docs/failures.md`) — an exception nothing
      targets can never fire, so it never shows up in the demo.
- [ ] Every `linkOnCreate.<ref_field>.query.entity` is an entity type you kept (not nulled
      out), and every `filter.stateNotIn` entry is a real state of that target. Omitting
      `filter` is fine — the engine links only to targets not yet in a terminal state.
      With `required: true`, the target needs its own generator, or this entity is never
      created.

### Checklist C' — Customer experience (Rule P9; skip only for an SE-requested internal portal)

- [ ] The persona and their 3–5 top tasks are written down, and each task has a screen
      with a task-shaped nav label.
- [ ] No `entity-list`/`entity-map`/`entity-analytics`/`entity-summary-card`/`status-map`,
      on home or in screens, points at a private or back-office entity type.
- [ ] No `domain: ops` entity appears in `screens.public` or `home.public`, unless it is a
      genuinely public status view.
- [ ] Every `home.public` module makes sense to a signed-out visitor on the real
      company's homepage.

### Checklist D' — Flavor ticker (Rule P7)

- [ ] A `template: ticker` module is the first entry in the public `home.public` list.
- [ ] It has 6-8 generated, industry-flavored, light/funny headlines — not copied
      from another industry's config, not generic placeholder text.

### Checklist D — Platform supplements (Rules P1–P3, P8 above)

- [ ] Every entity in `industry.entities` has a `domain` of `"customer"` or `"ops"` —
      including any base types (`citizen`/`service_request`/`bill`/`cart` → customer,
      `incident`/`work_order` → ops) you kept.
- [ ] Every base city entity (`citizen`/`service_request`/`bill`/`cart`/`incident`/`work_order`)
      your industry does NOT reuse **completely as-is** is set to `null` in `entities:`
      (this includes `service_request` if you're defining your own version under a new
      key — see Rule P8). Confirmed with the `helm template` command in Rule P8, not
      just by eyeballing the overlay file.
- [ ] If the industry has a device/asset fleet: every `industry.iot.deviceTypes[]` entry
      has its own `displayName` set (not `terminology.iotCategory1/2/3`, which isn't real).
- [ ] If `status-map` with `clusterBy: zone`: the device types declare `zones`, and every
      zone has a position in `terminology.iotZonePositions` or the screen's `zonePositions`.

### Checklist E' — Fleet / moving-map entities (Rule P6)

- [ ] No `entityType: journey` and no `journeyService` block for a fleet (that path is broken).
- [ ] The fleet entity is an entity-engine type with a `domain`, states per leg/stop, and
      `computed.position.waypoints` lists for every state it should appear in.
- [ ] If routes should be visible, matching `line` shapes are added to `background.shapes`.

### Checklist E — Images

- [ ] `theme.heroImage`, `theme.logo`, `theme.favicon` (when set) use direct-download URLs
      only (`http(s)://...`, downloaded at pod startup into `/industry-assets/`). Never
      invent a local path like `/nhvr-logo.svg` — unless that exact file is actually
      committed to `frontends/public-portal/public/` AND `frontends/ops-dashboard/public/`,
      it 404s in-browser (broken image icon). No Google Drive, Dropbox, or invented
      `raw.githubusercontent.com` URLs either.
- [ ] `theme.logo` is almost always best left **omitted**: the branding-provisioner Job
      auto-generates an on-brand logo (a mark in `theme.colors.brand` + `company.name`)
      at deploy time and the chart wires it in as the default automatically for any
      non-`city` industry — no asset to source or commit. Only set `theme.logo`
      explicitly when the SE provided a real brand asset URL to use instead.
- [ ] `theme.favicon`, if left unset, falls back to the default Meridian favicon — fine
      for most configs; only override with a real URL if the SE explicitly wants one.

---

## Step 5 — Write, validate, iterate

1. Write the complete YAML to `helm/values-<industry>.yaml`.

2. Run the validator:
   ```bash
   node scripts/validate-industry-config.mjs helm/values-<industry>.yaml
   ```

3. If the validator reports errors, read each one carefully and fix the root cause in the
   file. Common patterns (exact wording the validator prints, as of its current
   implementation in `scripts/validate-industry-config.mjs`):
   - `missing routing key for <x>` → add `<x>` to `routing`, or remove it from
     `terminology.requestCategories`
   - `invalid service name <x>` → replace with one of the fixed keys (Checklist B)
   - `invalid flow id <x>` → `<x>` must be the exact key of an `industry.entities`
     type that has `states` + `initial` — there is no other valid form anymore
   - `entities.<type>.computed.position.waypoints.<state> must be an array of points`
     → wrap the point in `[...]`, even for a single point
   - `entities.<type>.fields.<field> is required but has no default, no
     generator.fields.<field> hint, and no effect sets it` → add a
     `generator.fields.<field>` hint (or a `default`, or confirm some effect
     really does set it)
   - `entities.<type>...effects[...].fields.<field> is the literal string "<field>"`
     → you meant `{ from: "<field>" }`, not a bare string
   - `entities.service_request is redefined (non-null)` → give your entity a new
     key instead and null `service_request` (Rule P8)
   - `... uses 'when.faultGate' (removed)` → follow the message: `exception: <gate>` if
     the target is an isError state, otherwise keep only `when: { probability }`
   - `... declares exception "<x>" but its target state ... is not isError: true` → point
     it at an `isError: true` state (add one if needed)
   - `... exception "<x>" is declared after the unconditional transition ...` → move the
     exception transition above its success sibling
   - `... reuses exception name "<x>"` → exception names must be unique industry-wide
   - `failures.catalog...: unknown business exception "<x>"` → declare it as
     `exception: <x>` on a transition, or fix the name
   - `entities.<type>.linkOnCreate.<field>.query.entity "<x>" is not a key in entities`
     → link to an entity type you kept (you may have nulled the target)
   - `...linkOnCreate.<field>.query.filter.stateNotIn "<s>" is not a state of "<x>"` →
     use the target's own state names, or drop `filter` to use the terminal-state default
   - any `/<path> must ...` message (no leading entity/field name) is a raw
     AJV schema error — check it against `docs/industry-config.schema.json`
     directly if the message alone isn't clear

4. Re-run the validator. Repeat until every file prints:
   ```
   ✓ helm/values-<industry>.yaml valid
   ```
   (that is the validator's actual, exact success line — it does not print the
   company name or the words "industry config").

5. Never report success until the validator passes with zero errors.

---

## Step 6 — Output

After the validator passes, print:
1. The deploy command:
   ```
   ./scripts/deploy.sh install -f helm/values-custom.yaml -f helm/values-<industry>.yaml
   ```
2. A 3–5 bullet rationale: why these entity types, screens, and flows were chosen.
   Include the portal persona, their top tasks mapped to screens, and which entities
   feed Dynatrace only (no portal screen).
3. Any manual steps needed (only if `theme.logo`/`theme.favicon` were explicitly set
   to a real brand asset URL rather than omitted).

---

## Quick reference — LLM failure patterns and their fixes

These are the mistakes that appeared most frequently across Google Gemini, local models,
and Claude itself when generating industry configs. Read this list before writing any YAML.

| Mistake | Correct approach |
|---------|-----------------|
| `routing:` nested inside `terminology:` | `routing:` is a sibling of `terminology:`, not a child |
| Missing `other` in `routing:` | Always add `other: "General Support"` or equivalent |
| `entity-list` / `entity-map` / `entity-analytics` of a private or back-office entity (accounts, payments, fraud alerts, bookings, customs) on the portal | Those show every customer's data. Use `entity-journey` + `ownerField` for the customer's own things, and leave back-office entities to `dynatrace.flows` + ops-dashboard (Rule P9) |
| Giving every generated entity a portal screen "so the data shows up" | Generators feed Dynatrace. Only entities the persona would see on the real website get a screen (Rule P9) |
| Nav labels that are entity plurals or queues ("Containers", "Fraud alerts", "Lending pipeline") | Name screens after customer tasks: "My shipments", "Book a container", "Apply for a card" |
| Invented `serviceNames` keys (`grid-operations`, `field-service`) | Use only the deployment-name keys in Checklist B — note `customer-entity-service`/`ops-entity-service`/etc. ARE valid, they're the current real service names |
| Invented `flows` ids, or using an old legacy id (`service-request`, `tax-payment`, `aircraft-turnaround`, ...) | The legacy ids were removed entirely — every `dynatrace.flows` entry must be the exact key of a real `industry.entities` type with `states`/`initial` |
| `billing` / `store` in `screens.public` of a non-city industry | Remove them — they're wired to the city's `bill`/`cart` (Checklist B) |
| Entity with generator but no `dynatrace.flows` entry | Add it to `dynatrace.flows`. A portal screen is optional and only for customer-visible entities (Rule P9) |
| Transition with only `when: { probability }`, no `timer` | Add `timer:` — `when` is a filter, not a trigger |
| Unquoted `y:` in waypoints | Always write `"y": 280` |
| Entity missing `domain` | Add `domain: "customer"` or `domain: "ops"` right after `idPrefix` — including base types |
| City's `citizen`/`bill`/`cart`/`incident`/`work_order` left active in a non-city industry | `null` out every one you don't reuse — the chart's base `values.yaml` merges in underneath your overlay, it doesn't get replaced |
| `status-map clusterBy: zone` with no `zones` / zone positions | Add `iot.deviceTypes[].zones`, plus `terminology.iotZonePositions` (or the screen's `zonePositions`) with zone → {x, y} centers. Otherwise the dots scatter randomly (Rule P3) |
| Adding `terminology.iotCategory1/2/3` / `iotIdPrefix1/2/3` | **Don't** — this isn't a real mechanism (confirmed: nothing in the codebase reads these keys). Set `displayName` directly on each `industry.iot.deviceTypes[]` entry instead |
| Fabricated image URLs | Unsplash URLs or omit — never invent GitHub raw paths |
| Mirroring `dynatrace.flows` into `analytics.flows`/`flowLabels` | Not needed — `analytics` is legacy, read only by traffic-bot as a fallback when `dynatrace.flows` is empty |
| Setting only `brand`/`accent`, or omitting `company.assistant` / some `terminology` nouns | Those maps deep-merge too: the city's other shades, "Meri", and city nouns show through. Set them all (authoring prompt, "THE BASE CONFIG") |
| `when: { field: ..., equals: ... }` meant to test a *linked* entity | Add `link: <ref_field>` — `{ link, field, equals\|notEquals }` reads `field` on the linked entity; without `link` it reads this one |
| `generator.fields.<f>: { values: [...] }` on an `enum`/`number` field, or expecting `unique` from it | Map `values` work only on `string` fields, without `unique`. Use `[{ values: [...] }]` for `unique`, `{}` for an enum's own `values:`, `{ min, max }` for numbers |
| Claiming validator passes without running it | Always run and show the output |
| `computed.position.waypoints.<state>` as a bare `{x, "y"}` object | Must be a list, even for one point: `[{x, "y"}]` — a bare object crashes the backend on startup |
| A required field generated with no `default` and no `generator.fields.<field>` hint | Add a `generator.fields` entry (needed even for `enum` fields with their own `values:`) — otherwise it's `null` on every record, forever |
| `effects[].fields.<x>: "<x>"` expecting it to copy the entity's own field | A plain string is always a literal — use `{ from: "<x>" }` to copy a value |
| Fleet/moving map built on `entityType: journey` / `journeyService` | Broken today (no routing without `domain: journey`, no list endpoint, no generator, no movement) — use an entity-engine entity with `computed.position` waypoints (Rule P6) |
| `when: { faultGate: ..., probability: ... }` for an error branch | Removed — use `exception: <name>` into an `isError` state, listed before its success sibling; it's 0% until a failure targets it |
| Exceptions declared but no `failures.catalog` entry targets them | Add an industry-specific failure with a `business_exception` action naming them, or the exception can never be demoed |
| `linkOnCreate` pointing at a nulled-out / renamed entity, or `stateNotIn` with the wrong entity's states | Target must be a kept entity type; `stateNotIn` lists the *target's* states (or omit `filter` for the terminal-state default) |
