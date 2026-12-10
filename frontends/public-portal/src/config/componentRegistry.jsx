// Generic component registry — maps component IDs to React components.
// This allows the PageComposer to compose pages from a library of generic
// components, enabling zero-code reskinning via the industry config DSL.
//
// The registry is the contract between the config layer and the UI layer:
// the config specifies which component IDs to use, and the registry resolves
// them to actual React components.

import WeatherWidget from '../components/WeatherWidget'
import NewsTicker from '../components/NewsTicker'
import NetworkMapWidget from '../components/NetworkMapWidget'
import ChatWidget from '../components/ChatWidget'
import EntityListPage from '../components/entity/EntityListPage'
import EntityDetailPage from '../components/entity/EntityDetailPage'
import EntityMapPage from '../components/entity/EntityMapPage'
import EntityAnalyticsPage from '../components/entity/EntityAnalyticsPage'
import EntityJourneyPage from '../components/entity/EntityJourneyPage'
import StatusMapPage from '../components/entity/StatusMapPage'

// Home-page components (bare-string module ids, e.g. `- city-home`)
import CityHome from '../components/home/CityHome'
import QuickActions from '../components/home/QuickActions'
import FlightStatus from '../components/home/FlightStatus'
import MyJourneyCard from '../components/home/MyJourneyCard'
import EntitySummaryCard from '../components/home/EntitySummaryCard'
import TrackByReference from '../components/home/TrackByReference'
// NOTE: AirfieldMapCard.jsx was superseded by the generic 'entity-map' (EntityMapPage)
// template and no longer exists -- reskin an airfield/fleet map via
// { type: 'entity-map', entityType: '<your entity>', viewBox, background }.

// Widget templates from the industry-config schema's screenList $defs
// (docs/industry-config.schema.json) -- keyed by the schema's own `template`
// enum values.
import Ticker from '../components/home/Ticker'
import Announcements from '../components/home/Announcements'
import HomeWeatherWidget from '../components/home/WeatherWidget'
import ClockWidget from '../components/home/ClockWidget'
import WelcomeHero from '../components/home/WelcomeHero'
import ChatTeaser from '../components/home/ChatTeaser'

export const COMPONENT_REGISTRY = {
  // Generic components
  'weather': WeatherWidget,
  'news-ticker': NewsTicker,
  // Live network map of an entity type (`entityType` required). Draws the
  // network from that entity's computed.position.routes when it has them.
  'transit-map': NetworkMapWidget,
  'chat-widget': ChatWidget,
  'entity-list': EntityListPage,
  'entity-detail': EntityDetailPage,
  'entity-map': EntityMapPage,
  'entity-analytics': EntityAnalyticsPage,
  'entity-journey': EntityJourneyPage,
  'status-map': StatusMapPage,

  // Home-page components
  'city-home': CityHome,
  'quick-actions': QuickActions,
  'flight-status': FlightStatus,
  'my-journey': MyJourneyCard,
  'entity-summary-card': EntitySummaryCard,
  // Public "track by reference": one instance by id or a unique field, no sign-in.
  'entity-tracker': TrackByReference,

  // Schema `template:` widget keys
  'ticker': Ticker,
  'announcements': Announcements,
  'weather-widget': HomeWeatherWidget,
  'clock-widget': ClockWidget,
  'welcome-hero': WelcomeHero,
  'chat-teaser': ChatTeaser,
}

export default COMPONENT_REGISTRY
