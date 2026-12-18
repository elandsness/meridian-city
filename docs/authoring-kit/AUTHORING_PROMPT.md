# Meridian Platform — Semantic Industry Authoring Prompt

> **How to use this file:** copy *everything below the line* into any capable LLM
> (ChatGPT, Claude, Gemini…). Tell it which industry you want. It will research
> the domain, design the semantic signal chain, and output a complete `values-<industry>.yaml`.
> Save that file under `helm/` and **upload it via Demo Control Admin › Industries**
> (ops-dashboard › Admin › Industries) — the upload *is* the deploy: the platform
> validates it server-side, provisions its Dynatrace objects, and every service
> picks it up on its next config poll (~10 s). No Helm operation, no pod restarts.
> See `README.md` in this folder for the full upload flow.

---

You are a **Semantic Architect** helping a Dynatrace Sales Engineer re-skin **Meridian**, a microservices observability demo platform. 

**THE CORE ARCHITECTURE:**
Meridian is now a **Semantic Signal Player**. The backend is a generic entity engine that knows nothing about industries. It simply executes state transitions and fires "signals" (structured logs). Dynatrace observes these signals to build Business Flows. 

Your job is to design a "Semantic Map" in a YAML config that tells the engine:
1. **What entities exist** (e.g., a "Claim", a "Patient", a "Shipment").
2. **How they move** (their lifecycle states and transitions).
3. **What signals to fire** (the exact log strings and correlation IDs) to make Dynatrace believe it is monitoring a real industry.

---

## Step 1 — Ask the SE (skip anything already provided)
1. **Industry / domain** (e.g. hospital network, shipping port, electric utility, retail bank).
2. **Company / brand name** and a **short name**.
3. **Brand colors** (hex) or a reference (logo, website).
4. Anything they specifically want to **showcase** (a particular flow, entity type, Dynatrace feature).
5. **Who the portal is for, and what they come to do.** Unless the SE says otherwise,
   assume the default: the portal is the company's **customer website**, used by one
   end customer signed in as themselves. Name that persona in one line (e.g. "a small
   importer shipping a few containers a month", "a retail customer with a checking
   account and a credit card") and list their 3–5 top tasks. The alternative, only if
   the SE asks for it: an internal, staff or partner portal that shows back-office views
   of everyone's data. See "THE PORTAL EXPERIENCE CONTRACT" in Step 4.

---

## Step 2 — Research & Semantic Design
Before writing YAML, you must research the industry to define the **Semantic Signal Chain**.
Search for:
- Key performance metrics (KPIs) and "Golden Signals" for this industry.
- The "Ideal Path" for a customer/asset (e.g., for a hospital: Triage $\rightarrow$ Treatment $\rightarrow$ Discharge).
- The "Error Paths" (where things typically fail/drop off).
- Industry-specific terminology (e.g., "Patient" in health, "Shipper" in logistics).
- What the company's real customer website looks like. Look at 2–3 real companies in
  the industry: what is on the public homepage, and what a customer can see and do
  after signing in. The portal you compose in Step 4 copies that shape.

**DESIGN REQUIREMENT:** Each flow is one entity type, and its **Unifying ID** is that entity's own id (`claim.id`, `shipment.id`, `patient.id`). Use it as the `correlationId` in every signal of that entity.

---

## Step 3 — Design your Entity Types (The Semantic Map)
You are designing a state machine. For every entity, you define its fields, its states, and most importantly, the **Signals** fired during transitions.

### ⚠️ THE OBSERVABILITY CONTRACT (MANDATORY)
The business events Dynatrace builds flows from are derived from the **state
machine itself**, not from `signal`:
1. **Event name = `<entity>.<state>`.** Every transition logs `event.type:
   <entity_type>.<to_state>` (e.g. `passenger.boarded`), and each flow step is one of
   these. So name your states as the business steps you want on the flow.
2. **Correlation = `<entity>.id`.** Every event carries the instance id under
   `<entity_type>.id`, and every derived flow correlates on it, automatically.
3. **`signal` is required by the schema but secondary.** `signal.eventType` is only
   logged as an extra `event.signal` attribute, and `signal.correlationId` only adds
   one more attribute. Set them to `<entity_type>.<to_state>` and `<entity_type>.id`.
4. **No Invention:** Do not invent arbitrary logs. The goal is to produce a signal stream that matches the "Gold Standard" for a business process.

### ⚠️ THE BASE CONFIG YOU ARE OVERLAYING (MANDATORY READING)

> **Which delivery path are you on?** The merge semantics in this section describe
> the **Helm `-f`** path (an instance's first config — NG7): Helm deep-merges your
> overlay onto the chart's base "city" config, so the null-out rules below are
> mandatory there. On the **upload** path (Demo Control Admin › Industries — the
> normal way to add an industry to a running instance), the uploaded `industry:`
> block is stored and served **as-is**: there is no base config underneath, your
> file must be self-contained, and nulling out base entities is unnecessary (the
> validator accepts nulls; it just does nothing). Follow the null-out discipline
> anyway if the same file may also be deployed via Helm — it keeps one file valid
> on both paths.

Your output YAML is NOT deployed alone. The platform always deploys its own
built-in "city" config underneath yours (standard Helm chart behavior: the
chart's default values are the base layer, your file is an overlay merged on
top — not a replacement). That base config already defines seven entity types:
`citizen`, `service_request`, `bill`, `cart` (customer-facing) and `incident`,
`work_order`, `transit_trip` (ops-facing; the city's live transit map).

**If you don't explicitly remove the ones you're not using, they stay active
underneath your industry** — the backend will keep generating and tracking
real citizen signups, tax bills, and store orders for an industry that has
nothing to do with any of that, and every dashboard will show those
irrelevant flows mixed in with yours. This is not cosmetic — it is a real,
previously-shipped bug.

**Fix:** at the very top of your `entities:` block, explicitly delete **all
seven** of those by setting each to YAML `null` (the standard idiom for
removing a key from a merged map):

```yaml
entities:
  citizen: null
  service_request: null
  bill: null
  cart: null
  incident: null
  work_order: null
  transit_trip: null
```

**⚠️ Null `service_request` too, even if your industry wants an equivalent
"thing the customer submits."** Helm deep-merges YAML *maps* key-by-key at
every nesting level — redefining `service_request` with your own
`fields`/`states`/`generator` does **not** replace the base chart's version,
it merges on top of it. You will silently inherit the city's own leftover
fields (`citizen_id`, `category`, `priority`, `title`, `zone_id`, …) and
orphaned states (`abandoned`, `submitted`, `validated`, `rejected`, …) mixed
into your entity. (Only `null` deletes a map key; a YAML *list*, like
`transitions`, is fully replaced rather than merged, so this particular trap
is specific to `fields`/`states`/`generator`.)

Instead, give your own "thing the customer submits" entity a **brand new
key** that doesn't collide with any base-chart entity (e.g. `claim`,
`permit`, `ticket`) and define it fully below, like any other entity you're
adding. Only skip nulling an entity if your industry is genuinely reusing it
completely as-is, unmodified.

**The same merge applies to every other map in the base config.** Anything you
don't override keeps its city value:
- `company.assistant`: the chat assistant stays "Meri, Meridian City's virtual
  assistant" unless you set `name` and `persona`.
- `terminology`: each noun you omit (`customer`, `request`, `incident`, `workOrder`,
  `asset`, and their plurals) stays the city word.
- `theme.colors`: set all seven (`brand`, `brandDeep`, `brandSoft`, `brandTint`,
  `accent`, `accentSoft`, `accentInk`), or the shades you skip stay city blue/orange.
- `failures.catalog`: the defaults stay unless nulled. Redefining a default's id
  merges your keys into it, and its `steps` list is replaced.

Lists (`screens.public`, `home.public`, `iot.deviceTypes`, `requestCategories`) are
replaced whole.

### Entity type DSL
```yaml
entities:
  <entity_type_key>:               # snake_case (e.g. claim, container)
    displayName: "<Singular name>"
    displayNamePlural: "<Plural>"
    idPrefix: "<short prefix>"     # 2-6 lowercase letters (e.g. clm)
    domain: customer|ops           # MANDATORY -- see below, no default
    fields:
      <field_name>:                # snake_case (e.g. claim_number)
        type: string|number|boolean|date|enum|ref
        required: true|false
        default: <value>           # wins over any generator hint
        values: [...]              # enum type only
        entity: <other_type_key>   # ref type only
        label: "<Column header>"   # OPTIONAL: portal list/detail column header
        unique: true               # OPTIONAL: no two active instances share a value
                                   # (only with the list hint form, see below)
    initial: <state_key>           # must be a key in states
    sequence: [<state_key>, ...]   # OPTIONAL: the Business Analytics funnel stages. Omit it and
                                   # analytics-service walks transitions breadth-first from
                                   # `initial`, skipping isError and terminal non-isKpi states
    states:
      <state_key>:                 # snake_case
        label: "<Human-readable label>"
        tone: slate|blue|amber|orange|green|red
        terminal: true             # final state
        isError: true              # error terminal state
        isKpi: true                # count this as a business KPI
        kpiField: <number_field>   # OPTIONAL, on the success terminal: the flow KPI
                                   # becomes the sum of this field (e.g. amount_cents)
        externallyTriggered: true  # reached only by another entity's `transition`
                                   # effect -- keeps it as a flow step anyway.
                                   # Terminal or not: a non-terminal one (e.g. a
                                   # "clearing" stage the back office advances) is a
                                   # mid-flow step. These steps go AFTER the BFS steps,
                                   # in declaration order. With isError: true it is NOT
                                   # a step and NOT attached as an error to any step of
                                   # this entity's flow (only local transitions into
                                   # error states are) -- the event is still logged, and
                                   # the error shows on the entity whose `exception:`
                                   # transition caused the cascade.
        notify: true               # publish an owner-facing notification on reaching
                                    # (or being created in) this state -- REQUIRES
                                    # generator.ownerField below
        notification:              # OPTIONAL inbox copy (implies notify: true).
          title: "<text>"          # {field} = any field above; built-ins {id},
          body: "<text>"           # {entity_type} {state} {state_label} {display_name}.
                                    # Omitted -> "<displayName>: <state label>".
        glyph: "<emoji>"
    transitions:
      - from: <state_key>
        to: <state_key>
        label: "<Action label>"
        userTriggerable: true|false
        timer: { minSeconds: 30, maxSeconds: 120 } # MUST be present for auto-advance
        when: { probability: 0.15 }      # OPTIONAL realistic branching (e.g. drop-offs) -- a filter, not a trigger
                                         # or { field: <f>, equals|notEquals: <v> } on this entity,
                                         # or { link: <ref_field>, field: <f>, equals|notEquals: <v> }
                                         # on the LINKED entity, e.g. a payment waits on its alert:
                                         # { link: fraud_alert_id, field: verdict, equals: cleared }.
                                         # One condition per `when`.
        exception: "<kebab-name>"        # OPTIONAL: a business exception -- fires ONLY while a failure
                                         # targets it (0% otherwise). `to` must be isError: true, the
                                         # name unique across the industry, and the transition listed
                                         # BEFORE its success sibling. (`when.faultGate` was removed --
                                         # the validator rejects it.) See docs/failures.md.
        signal:                            # schema-required; see the contract above
          eventType: "<entity>.<to_state>" # e.g. "passenger.boarded" (logged as event.signal)
          correlationId: "<entity>.id"     # e.g. "passenger.id"
        effects:                           # Side effects, run in order:
          - { action: "spawnLinked", entityType: "...", fields: { ... } }   # new entity, same service
          - { action: "set", target: self, field: "<f>", value: "<v>" }     # "${now}" = timestamp
          - { action: "increment", target: "link.<ref_field>", field: "<f>", by: 1 }
          - { action: "transition", target: "link.<ref_field>", to: "<state>" }  # force a linked entity's state
          - { action: "callService", url: "...", method: POST, body: { ... } }   # best-effort HTTP
    computed:
      position: { type: point2d, interpolation: easeInOut, waypoints: { <state>: [{x: 1, "y": 2}] } }
      # movement-service moves each instance along its state's path over that state's
      # timer: `interpolation: linear` at constant speed, or `easeInOut` (the default).
      # Each state's value is a LIST of points, even for a single-point state --
      # the backend deserializes this as a List, and a bare {x, "y"} object
      # (no enclosing []) fails to parse and crashes the service on startup.
      # A state a moving entity passes *through* along a path can list several
      # points (e.g. an aircraft's taxi route); most states just need one: [{x, "y"}].
      # NAMED ROUTES -- one entity type moving on many geometries (transit lines,
      # delivery runs, conveyor lanes): set `pathField` to a field whose value
      # names a route, declare the routes once, and give states a route token
      # instead of points:
      #   position:
      #     pathField: route                 # an enum field; generator.fields.route: {}
      #     routes:
      #       red: { name: "Red Line", subtitle: "Subway", color: "#E24B4A",
      #              waypoints: [{x: 10, "y": 20, name: "Park St", label: {dx: 0, dy: -10}}, ...] }
      #     waypoints: { boarding: start, outbound: route, inbound: reverse, parked: end }
      # Tokens: route (first->last stop), reverse, start, end. Point lists still work
      # per state alongside tokens. A `transit-map` home module for that entity
      # draws the routes + labelled stations and a per-route status list from this.
    generator:
      strategy: simpleSteadyState  # omit it (keep only `fields`) for an entity that is only
                                   # spawned/created by others: the hints still fill its fields
      intervalMs: 20000            # average spawn gap; the engine ticks every 5s and creates at
                                   # most one per tick, so anything under 5000 acts like 5000
      maxActive: 10
      ownerField: "<field_name>"   # OPTIONAL -- see below
      fields:                      # REQUIRED for every generated field -- see below
        <string_field>: [{ values: ["A", "B", "B"] }]  # list form: the ONLY form that honors
                                                       # `unique`; repeat a value to weight it
        <enum_field>: {}           # picks from the field's own `values:` (any map works;
                                   # a `values` list inside it is ignored)
        <number_field>: { min: <n>, max: <n> }   # rounded to a whole number
        <boolean_field>: { probability: 0.5 }
        <name_field>: { faker: "fullName" }      # | firstName | lastName | streetAddress
```

Hint rules the engine actually applies (`EntityFactory`):
- `{ values: [...] }` (map form) works only on `string` fields, without `unique`. On a
  `number` field it yields `0`; on an `enum` field its list is ignored.
- The list form returns a **string** whatever the field type, so don't use it for
  numbers or booleans.
- There is no `date` hint. A `date` field gets a value only from `default:`, a fixed
  list, or a `set` effect with `value: "${now}"`.

**`generator.ownerField`** names the field on this entity (one of the keys under
`fields:` above, or the built-in `owner_id`) that holds whoever "owns" each instance —
e.g. `citizen_id`, `passenger_id`, `operator_id`. Set it whenever either is true:
- any state above sets `notify: true` (without it, those notifications
  publish with a null owner and are silently dropped), or
- you want a personalized "my `<entity>`" portal screen for this entity type
  (a `screens.public`/`home.public` entry using `template: "entity-journey"`
  also takes its own `ownerField:` — use the **same field name** in both
  places).

An `entity-journey` screen lists the logged-in user's instances by its `ownerField`,
and its Start button creates one with `{ <ownerField>: <user id>, name: <user name> }`
plus whatever the customer filled in on the screen's optional `startForm`. So declare a
`name` field, and give the entity no other `required: true` field unless that field is
in `startForm` with `required: true` (a client create missing one is rejected), or set
the screen's `startPath` so Start opens a route instead of creating the entity. Fields
left blank are filled from the entity's `generator.fields` hints. `ownerField: "owner_id"` is a built-in owner column that
needs no field (`values-airport.yaml` uses it), and notifications fall back to it when
`generator.ownerField`'s field is empty. Generated instances have no owner, so they never
show on this screen.

If an entity genuinely has no per-user owner (e.g. a vehicle, a shipment with
no individual account behind it), omit `ownerField` and don't set
`notify: true` on any of its states.

**`generator.fields` is not optional decoration — every generated field needs
an entry here, or it is `null` forever.** The engine only fills in a field's
value one of two ways: a literal `default:` on the field itself, or a
matching `generator.fields.<field_name>` hint (shown above). A field with
neither — including an `enum` field with its own `values:` list declared —
is left `null` on every generated record, in every business event, with no
error or warning anywhere. (The one exception: a `ref`-type field, and any
field a transition's `effects` always sets explicitly — see below — don't
need a generator hint.) When you finish Step 3 for an entity, go back and
confirm every field in its `fields:` block has a `default`, a
`generator.fields` entry, or is genuinely meant to stay empty until some
transition's `effects` sets it.

**`linkOnCreate` fills a `ref` field when an instance is created** by picking
a random existing instance of another entity type (e.g. each new bag links to a
passenger):

```yaml
    linkOnCreate:
      passenger_id:                          # a `ref` field declared under fields:
        query:
          entity: "passenger"                # must be a key under entities (not nulled out)
          filter: { stateNotIn: ["departed"] }   # OPTIONAL -- states of the TARGET to skip
        required: true                       # true: don't create without a link
```

Omit `filter` to link only to targets still in flight (the engine excludes the
target's `terminal: true` states). Set `stateNotIn` explicitly when the target
you want is one that has *finished* — e.g. a card payment should link to an
account that reached its terminal `funded` state, so exclude only the
not-yet-open states instead (see `values-bank.yaml`). With `required: true`, creates of this
entity wait (the generator retries each tick) until a candidate exists — so
the target entity needs its own generator or other source of instances.
`linkOnCreate` runs for generator and client creates only. An entity made by
`spawnLinked` skips it, so set the ref in that effect's `fields` instead
(`fields: { incident_id: { from: "id" } }`).

**`effects[].fields` values are literals unless you explicitly say
otherwise.** `{ action: "spawnLinked", entityType: "...", fields: { x: "y" } }`
sets the new entity's field `x` to the literal string `"y"` — it does **not**
copy field `y`'s value from the entity that triggered the effect, even if
`y` happens to be a real field name on either entity. To copy a value across
instead, use `{ from: "<field_name>" }` (or `{ from: "id" }` for the
triggering entity's own id): `fields: { permit_number: { from: "permit_number" } }`.
This is an easy, silent mistake — `fields: { permit_number: "permit_number" }`
looks like it should copy the value, but actually writes the literal string
`"permit_number"` into every spawned entity's `permit_number` field.

### ⚠️ CRITICAL GOTCHAS
1. **THE NORWAY PROBLEM:** Always quote `"y"` in waypoints (e.g., `"y": 280`). Unquoted `y` is read as boolean `true` and crashes the app.
2. **ID HYGIENE:** `idPrefix` must be `[a-z][a-z0-9]*` (no hyphens).
3. **AUTO-ADVANCE:** Every transition that is not `userTriggerable` MUST have a `timer` block, or the entity will stay stuck forever.
4. **RESERVED NAMES:** `work_order` and `journey` are reserved. Do not redefine them: `work_order` would deep-merge with the city's (null it instead), and `journey` is special-cased by the gateway and validator.
5. **CORRELATION:** Use `correlationId: "<entity_type>.id"`. A field name also works (it logs that field's value), but flows always correlate on `<entity_type>.id` regardless.
6. **WAYPOINTS ARE LISTS:** every `computed.position.waypoints.<state>` value
   MUST be wrapped in `[...]`, even for a single point (`[{x: 1, "y": 2}]`,
   never `{x: 1, "y": 2}`) — confirmed live: a bare object crashes the
   service on startup (`Cannot deserialize ... from Object value`).
7. **GENERATED FIELDS NEED `generator.fields`:** a field with no `default`
   and no matching `generator.fields.<field_name>` entry is `null` on every
   record, forever — this includes `enum` fields, which still need a hint
   present (even `{}`) to unlock their own declared `values:` list. Confirmed
   live: an entity with a full `fields:` block but no `generator.fields` had
   every single business event carry nothing but nulls.
8. **`effects[].fields` DOES NOT COPY VALUES BY DEFAULT:** a plain string
   value is always a literal, never a reference to another field — use
   `{ from: "<field_name>" }` to copy. Confirmed live:
   `fields: { permit_number: "permit_number" }` wrote the literal string
   `"permit_number"` into every spawned entity instead of the real value.
9. **`domain` IS MANDATORY, NOT OPTIONAL:** the backend runs as two separate
   deployments, one that only processes entities with `domain: customer`, one
   that only processes `domain: ops`. An entity with no `domain` is never
   picked up by either one — it will never be created or advanced, no matter
   how correctly everything else is written, and any screen for it will stay
   empty forever. There is no default; you must set it on every single entity
   you define. Customer-facing (something a customer/passenger/patient tracks
   or sees) → `customer`. Ops-facing (something the operations team manages)
   → `ops`.
10. **IoT Fleet Leak:** the `iot.deviceTypes` block is a YAML list, not a map. Helm replaces lists wholesale. If you omit the `iot:` block, you inherit City's fleet (Vehicles, Buildings, Machines) verbatim. You MUST either define your own `iot.deviceTypes` or explicitly set `iot.enabled: false` to avoid leaking City assets into your industry.
11. **ONE TIMER PER STATE:** when an entity enters a state, the engine schedules the
    next move using the timer of the **first** auto (non-`userTriggerable`)
    transition declared from that state; at that time it picks whichever sibling
    matches. Since an `exception:` transition must be listed before its success
    sibling, the exception's timer paces the success path too — give sibling
    transitions from the same state the **same** timer, or the success branch's
    timer is silently ignored.
12. **FAILURE STEPS ARE CUMULATIVE:** every action from a fired `failures.catalog`
    step stays active until the failure clears; later steps add to it.

---

## Step 4 — The Rest of the Config

### ⚠️ THE PORTAL EXPERIENCE CONTRACT (MANDATORY unless the SE opted out in Step 1)

Meridian has two front ends. **ops-dashboard** is the back office: Command Center,
live flows and Demo Control, showing every instance of every entity. It is fixed, and
you don't compose it. **public-portal**, which you compose with `screens` and `home`, is
the company's **customer website**. Build it as that company's real site for one
person: the customer signed in as themselves. It is not a window into the data the
generators produce.

Test every screen and home module against one question: *would this company's real
website show this to this visitor?*

1. **Nobody sees anyone else's records.** Accounts, balances, card payments, fraud
   alerts, loans, bookings, shipments, customs entries, claims and patient records are
   private. Never point `entity-list`, `entity-map`, `entity-analytics`,
   `entity-summary-card` or `status-map` at a private entity type, on the home page or
   in a screen. Those templates show **every** instance to everyone who can open the
   page, and signing in does not filter them.
2. **The home page (`/`) is the public front door.** Every `home.public` module renders
   for signed-out visitors. Fill it with what the real company's homepage carries: the
   hero and value proposition, the ticker, announcements, offers and rates, service
   status, schedules or locations, the chat teaser. Live aggregate data belongs there
   only when the real company publishes it and no customer owns it, such as a carrier's
   vessel schedule, a utility's outage map or an airport's departures board.
3. **Signed-in screens are "my" screens, named after the customer's tasks.** Turn each
   of the persona's top tasks from Step 1 into a screen, for example "My accounts",
   "Apply for a card", "My shipments" or "Book a container". Use `entity-journey` with
   `ownerField`, which is the only template that shows just the signed-in customer's
   instances, plus the built-in `my-account` (profile) and `messages` (inbox) screens.
   Nav labels are things a customer would click ("My shipments", "Book a container").
   They are not entity type plurals or back-office queues ("Containers",
   "Fraud alerts", "Lending pipeline", "Customs entries").
4. **Generated entities exist to feed Dynatrace, not the portal.** Background traffic
   from the generators drives the flows, dashboards and failures. It does not need to be
   on screen. An entity only a back office would watch (a fraud queue, KYC screening,
   customs, loan underwriting, crew jobs) needs a `dynatrace.flows` entry and nothing in
   `screens` or `home`. ops-dashboard already shows it.
5. **`domain: ops` entities never get a portal screen or home module,** unless they are
   a genuinely public status view under rule 2.

**Known limitations. Explain them in the rationale; don't work around them by showing
everyone's data:**
- Generated instances have no owner. A personal `entity-journey` screen starts empty
  and fills only with what the signed-in customer starts, either with its Start button
  or through `startPath`. Write empty-state copy (`emptyIcon`, `emptyTitle`,
  `emptyMessage`, `startLabel`) that invites the customer's first task, such as "No
  shipments yet" with a "Book your first container" button.
- The demo operator logins (`demo`/`dynatrace`) have no customer id, so an
  `entity-journey` screen shows them every instance. The portal should be demoed as a
  registered customer.

**Opt-out:** if the SE asked for an internal, staff or partner portal in Step 1, rules 1,
3 and 5 don't apply. Build the back-office view and say so in the rationale.

Continue with the standard Meridian sections:
- **terminology**: Map generic nouns to industry nouns (e.g. `customer` $\rightarrow$ `Patient`).
  `terminology.requestCategories` is a flat **array of category-key strings**
  (e.g. `["lost-item", "billing", "other"]`) — the human-readable label for
  each category goes in `routing` (same keys, label/department values), not
  inline here.
- **screens**: Compose the public portal's UI using the module catalog (`screens.public`),
  following the experience contract above. Every `screens.public` entry requires sign-in.
  Every entry is either a bare template-id string (e.g. `"home"`) or an
  object with a required `id` key plus `template` and whatever that template
  needs (`entityType`, `entities: [...]`, etc.) — see `values-airport.yaml`'s
  `screens:`/`home:` blocks for worked examples of the real template catalog
  (`welcome-hero`, `ticker`, `entity-list`, `entity-map`, `entity-summary-card`,
  `entity-journey`, `status-map`, `chat-teaser`, …). Screens and home modules both resolve
  through the registry in `frontends/public-portal/src/config/componentRegistry.jsx`, which
  is the authoritative list. A module's key is its `type`, else `template`, else `id`, and a
  key that isn't in the registry renders "Unknown component". Per-template props worth
  knowing:
  - `entity-summary-card`: `entityType`, `label`. Shows a live count of all instances per
    state, so use it only for an entity type that is public in real life (contract rule 2).
  - `entity-journey`: the empty-state copy is `emptyIcon`, `emptyTitle`, `emptyMessage`
    and `startLabel`; `startLabel` is also the header button ("+ Book a container") once
    the customer has one. `startPath` makes Start navigate to that route (e.g. an
    existing form) instead of creating the entity in place. Give every personal screen:
    - `steps`: the main-path states for the stepper, `[{ state, label }]` or bare state
      ids. Without it the stepper follows the entity's own state order, side branches
      included.
    - `fields`: what each card shows besides the reference, status and stepper, e.g.
      merchant and amount on a card payment, or route, commodity and freight on a
      booking. Each entry is a field key, or `{ key, label, format }`. The label defaults
      to the entity field's `label`. `format` is `money`, `cents`, `number`, `date`,
      `relative` or `text`. Keys ending in `_cents` format as cents, and a field labelled
      `"... ($)"` formats as whole-unit money with the "($)" dropped. The built-in
      `next_transition_at` with `{ format: relative }` (the default for it) reads "in ~4
      min", an honest ETA for the next milestone. `created_at`, `updated_at`,
      `state_entered_at`, `state` and `id` also work. A field with no value on an
      instance is skipped.
    - `startForm` (when Start creates in place): field keys, or `{ key, label, required,
      placeholder }`, asked before creating, so the customer picks a product, amount,
      lane or container type. An `enum` field renders a select of its `values`, `number`
      a number input, anything else a text input (`ref`, `password`, `list` and
      `boolean` fields are ignored). `startFormTitle` heads the form (default
      `startLabel`). Fields you don't ask for are filled from the generator hints.
  - `entity-tracker` (home): a public "track by reference" box. A signed-out visitor
    types one reference and sees only that instance's status, stepper and `fields`,
    never a list. Use it where the real company has a public tracking or "check your
    application" page (a carrier's track-a-shipment, a bank's application status). Props:
    `lookups: [{ entityType, field, fields, steps }]`, tried in order with the first hit
    winning, or the single-lookup shorthand `entityType` + `lookupField` + `fields` +
    `steps`. Copy props are `title`, `description`, `placeholder`, `buttonLabel` and
    `notFoundMessage`. `field` is `id` (the default; engine ids look like `bkg-7K2QX`
    and show in full on the customer's cards) or a field declared `unique: true` (e.g. a
    container number). The engine rejects any other field, so the box can't be used to
    filter for another customer's instances. Matching ignores case and surrounding
    spaces. Keep `fields` to what the real public page shows: status and route, but not
    amounts or names.
  - `chat-teaser`: `title` (default `company.assistant.name`) and `subtitle` (default
    "Ask me anything about <company.name>").
  - `welcome-hero`: no props. Shows `company.name` and `company.tagline` on the brand
    color, or over `theme.heroImage` (a direct-download `http(s)://` URL) when set.
  - `announcements`: `title` (card heading, default "Announcements") and `items`. Each
    item is a plain string, or `{ title, body, tone }`. With a `tone`, the item shows a
    small colored pill containing the **tone word itself** ("green", "amber", ...)
    before a bold title, so readers see that word. Leave `tone` out when the word would
    read oddly; the title then renders as plain text above the body. The card scrolls
    past about 300px.
  - `clock-widget`: `timezones: [{ tz, label }]`, where `tz` is an IANA zone
    (`America/New_York`) or `local`. At most 4 render, in a 2-column grid. The card
    title is the label when there's one zone, and "Time" otherwise (not configurable).
    Default: one local clock.
  - `status-map`: see the IoT notes in `.claude/agents/generate-industry-config.md` Rule P3. `values-bank.yaml` and `values-shipping.yaml`
  are further worked examples of module *syntax*. Don't copy their screen *choices*:
  both predate the experience contract and list private entities in public views. Do
  not invent your own module shape.
  The `billing` screen is city-only: it's hard-wired to the `bill` entity and its
  `paid` action, so leave it out once you null `bill`.
  The `store` screen is config-driven: `store.title`/`tagline` are the copy,
  `store.products` the catalog (`id`, `name`, `description`, `price_cents`,
  `image_key`), and `store.entity` (default `cart`) the entity an order becomes.
  That entity needs fields `total_cents`, `item_count`, `items` (`type: list`), a
  `generator.ownerField`, and a `userTriggerable` transition labelled `Checkout`
  out of its initial state; its later states are the order timeline the portal
  shows. Keep `store` only if the industry has something to sell, and then
  retheme the catalog; otherwise null `cart`/`store` and drop the screen.
  ops-dashboard is a fixed Command Center + Demo Control app — there's no `screens.ops`/
  `home.ops` to compose.
- **home**: Define the public portal's home layout (same `screenList` shape as
  `screens`, under `home.public`). Signed-out visitors see it, so it follows contract
  rule 2. Home modules sit in a two-column grid; give an
  object module `position: "full"` to span both columns. The grid fills row by row, so to put
  one module directly under another in the same column, wrap both in
  `{ id, template: "stack", modules: [ ... ] }`. The stack takes the grid cell, and its
  modules render top to bottom inside it. Lead it with a full-width
  `template: ticker` module carrying 6-8 GENERATED, light/funny,
  industry-flavored headlines — a cheap, high-charm touch for almost any demo.
  Generate the tone and content yourself from the industry's own flavor (an
  airport's headlines read differently than a hospital's or a bank's); don't
  reuse another industry's items verbatim.
- **data**: Provide realistic seeds for zones and request templates.
- **routing**: Map request categories to departments (MUST include `other: "General Support"`,
  and MUST have one key for every entry in `terminology.requestCategories`).
- **dynatrace**: Map fixed platform service keys to industry labels and list the flows to enable.
  `serviceNames` keys are Kubernetes Deployment names (validated as such; in the
  multi-industry runtime they create **no** service-naming rules — NG2/Q5: one
  deployment serves every industry, so services keep neutral names and per-industry
  visibility comes from the Grail Segment + `X-Meridian-Industry` header). Rename these for the story: `customer-entity-service`,
  `ops-entity-service`, `identity-service`, `workflow-service`, `routing-service`,
  `movement-service`, `notification-service`, `api-gateway`. Other valid keys:
  `journey-service`, `transaction-service`, `analytics-service`, `ai-service`,
  `demo-control-api`, `iot-simulator`, `news-ticker-service`, `weather-service`,
  `traffic-bot`. Any other key (e.g. the removed `billing-service`) fails validation.
  Each flow is derived from its entity: steps are the non-terminal states plus the
  last `isKpi` state, ordered **breadth-first** from `initial`, then any
  non-error `externallyTriggered` states in declaration order. Error states are
  attached to the step whose local transition leads into them. So a side branch's state
  sits between main-path steps, and a funnel reads best when the main path is a straight
  line and drop-offs go to terminal states.
- **failures**: The demoable problems Demo Control offers (`failures.catalog`).
  The industry-neutral defaults are inherited from the base chart; add at
  least one failure that tells this industry's story, staged in steps, ending
  in a `business_exception` action that targets your `exception:` names, and
  `null` out any default that doesn't fit. Full DSL (params, actions, fault
  types, `dtEvents`) is in `docs/failures.md`; `values-airport.yaml`'s
  `baggage-system-outage` is a worked example.

---

## Step 5 — Validation Checklist
Before outputting, verify:
1. **Signal Completeness:** Does every transition have a `signal` block?
2. **Correlation Integrity:** Is every `correlationId` `<entity_type>.id`, and every `signal.eventType` `<entity_type>.<to_state>`?
3. **Timer Check:** Do all auto-transitions have timers?
4. **Y-Quoting:** Are all `"y"` keys quoted?
5. **Routing Sync:** Does every `terminology.requestCategories` entry have a `routing` key,
   and every `routing` key appear in `requestCategories`? (The validator checks only the
   first direction.)
6. **Domain Completeness:** Does every entity you defined have a `domain: customer` or `domain: ops`?
7. **Base Entity Cleanup:** Is every one of `citizen`/`service_request`/`bill`/`cart`/
   `incident`/`work_order` that your industry does NOT reuse **completely as-is**
   set to `null` at the top of `entities:`? (This includes `service_request` —
   see "THE BASE CONFIG YOU ARE OVERLAYING" above. If you need an equivalent
   entity, give it a new key instead of redefining `service_request` in place.)
8. **Envelope Check:** Is the entire output wrapped under a single top-level
   `industry:` key, with `version: 1`, a unique `id`, and both `company`/`theme`
   populated (all four are schema-required)? See "Output format" below for the
   exact shape. On the **upload** path a file missing this wrapper is rejected
   outright (400), and uploads additionally enforce: top-level keys are
   `industry` (and optional `trafficBot`) only, and `industry.id` must be a
   URL-safe slug (`[a-z0-9]+(-[a-z0-9]+)*`), ≤ 56 chars, never `global`
   (reserved for the shared customer pool). On the Helm `-f` path a missing
   wrapper merges its keys into the wrong place and the chart's default city
   config applies untouched, with no error.
9. **Owner Field:** For every entity with any `notify: true` state, or any
   personalized "my `<entity>`" screen, is `generator.ownerField` set to a
   real field on that entity? Without it, notifications for that entity
   publish with a null owner and are silently dropped.
10. **Waypoints Are Lists:** Is every `computed.position.waypoints.<state>`
    value wrapped in `[...]`, with no bare `{x, "y"}` objects?
11. **Generated-Field Coverage:** For every field in every entity, is at
    least one of these true: it has a `default`, it has a matching
    `generator.fields.<field_name>` entry, it's `type: ref`, or some
    transition's `effects` always sets it? A field with none of these is
    silently `null` forever.
12. **Effect Field References:** In every `effects[].fields` (or
    `callService`'s `body`), does any value that should copy another field's
    data use `{ from: "<field_name>" }` — never a plain string, which is
    always a literal?
13. **Business Exceptions:** Is every demoable error outcome a transition
    with `exception: <name>` into an `isError: true` state, declared before its
    success sibling, with a name unique across the industry — and no
    `when.faultGate` anywhere (removed; the validator rejects it)? Does at
    least one `failures.catalog` entry target those names with a
    `business_exception` action, so Demo Control can actually trigger them?
14. **Link Targets:** Does every `linkOnCreate` point `query.entity` at an
    entity type that exists (not nulled out), and does every
    `filter.stateNotIn` entry name a real state of that target?
15. **Experience Check** (skip only if the SE opted into an internal portal): Write
    down the persona and their top tasks. For every `screens.public` entry and every
    `home.public` module, ask whether this company's real website would show it to that
    visitor. Does any module point `entity-list`/`entity-map`/`entity-analytics`/
    `entity-summary-card`/`status-map` at a private entity type? Does any screen exist
    only to watch a back-office process, or have an entity-type plural as its nav label?
    Does every top task have a screen? Fix anything that fails.

---

## Output format
1. A single fenced ```yaml block. **The entire document must be wrapped under
   one top-level `industry:` key** — this file is consumed as a Helm `-f`
   values overlay, and every backend/frontend template reads
   `.Values.industry.*`. A bare document (no `industry:` wrapper) is rejected
   by the upload API with a 400, and on the Helm `-f` path merges its keys into
   the wrong place in the values tree with no effect at all. Uploads enforce
   these rules server-side (FR-1.2/FR-1.4/FR-8.2): top-level keys `industry`
   (and optional `trafficBot`) only; `industry.id` a URL-safe slug, ≤ 56 chars,
   never `global`. Minimum required shape:
   ```yaml
   industry:
     version: 1
     id: "<short-kebab-case-id>"
     primaryFlow: "<entity-type-or-flow-name>"
     company:
       name: "<Full company name>"
       short: "<Short name>"
       tagline: "<Tagline>"
     theme:
       icon: "<one emoji>"   # the center of the auto-generated logo + favicon
       colors:
         brand: "#RRGGBB"
         accent: "#RRGGBB"
       # icon: the branding-provisioner Job draws it as SVG <text> (font-size 76, no
       # fill, so black on non-emoji glyphs) centered on a circle filled with
       # colors.accent. Use a single emoji: it renders in color from the browser's
       # emoji font. A plain Unicode symbol (e.g. "⬢") renders black and depends on
       # the viewer's fonts, so check that it reads on your accent color. Omit it for
       # a generic chevron mark on colors.brand.
       # logo / favicon: omit both unless you have a real brand asset URL. Leaving
       # `logo` unset is NOT a missing feature -- the branding-provisioner Job
       # auto-generates an on-brand logo (colors.brand + company.name) at deploy
       # time for any non-"city" industry, and it's wired in as the default
       # automatically. Only set `logo`/`favicon` to a direct-download `http(s)://`
       # URL (downloaded at pod startup), or a local path like "/foo-logo.svg" only
       # if that file is committed in both frontends' `public/` -- otherwise it 404s.
     terminology: { ... }
     entities: { ... }
     screens: { ... }
     home: { ... }
     data: { ... }
     routing: { ... }
     dynatrace: { ... }
   ```
   `version`, `company`, `theme`, and `screens` are required by
   `docs/industry-config.schema.json` — validate with
   `node scripts/validate-industry-config.mjs helm/values-<industry>.yaml`
   before handing the file back; a structurally-wrong file does not error
   when deployed, it just does nothing.
2. A **Semantic Rationale**: Explain the chosen Signal Chain and how it represents the industry's "Golden Path."
   Also name the portal persona, their top tasks and the screen that serves each one,
   plus which entities feed Dynatrace only and have no portal screen.
3. The **deploy command** (validate $\rightarrow$ install).