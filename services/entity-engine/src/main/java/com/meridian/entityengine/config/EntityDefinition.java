package com.meridian.entityengine.config;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import lombok.Data;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The shape of one entity type, deserialized from the authored
 * `industry.entities.<id>` config (see docs/industry-config.schema.json's
 * `entityType` $def — this class must stay in lockstep with that schema).
 */
@Data
@JsonIgnoreProperties(ignoreUnknown = true)
public class EntityDefinition {

    private String displayName;
    private String displayNamePlural;
    private String idPrefix;
    private String domain; // The ownership domain (e.g. 'customer', 'ops')
    private Map<String, FieldDef> fields = new LinkedHashMap<>();
    private String initial;
    private Map<String, StateDef> states = new LinkedHashMap<>();
    private List<TransitionDef> transitions = List.of();
    private Map<String, LinkOnCreateDef> linkOnCreate = Map.of();
    private ComputedDef computed;
    private GeneratorDef generator;
    private TriggersDef triggers;

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class FieldDef {
        private String type; // string | number | boolean | date | enum | ref
        private boolean required;
        // When generated (no client override), avoid a value already held by another
        // still-active instance of this entity type -- e.g. two flights shouldn't
        // simultaneously share a flight_number. Only applies to generator "values" lists.
        private boolean unique;
        @JsonProperty("default")
        private Object defaultValue;
        private List<String> values; // enum type only
        private String entity; // ref type only: another entity type id
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class StateDef {
        private String label;
        private String tone;
        private boolean terminal;
        @JsonProperty("isError")
        private boolean isError;
        @JsonProperty("isKpi")
        private boolean isKpi;
        private String glyph;
        private String kpiField;
        private boolean externallyTriggered;
        // Reaching this state (including being created in it) publishes an
        // entity lifecycle event to the entity-events topic
        // (EntityKafkaPublisher -> KAFKA_TOPIC_ENTITY_EVENTS -> notification-service),
        // which becomes an owner-facing inbox message. Config-driven on purpose:
        // no entity type or state *name* is special-cased in code.
        private boolean notify;
        // Optional inbox copy for that message. Setting it implies notify: true.
        // Omitted -> a generic "<Display Name>: <State Label>" message.
        private NotificationDef notification;

        public boolean notifies() {
            return notify || notification != null;
        }
    }

    /**
     * Owner-facing inbox copy for a notify state. `title`/`body` are templates:
     * `{field}` is replaced with that entity field's value, plus the built-ins
     * `{id}`, `{entity_type}`, `{state}`, `{state_label}`, `{display_name}`.
     * Unknown placeholders render empty.
     */
    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class NotificationDef {
        private String title;
        private String body;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class TransitionDef {
        private String from;
        private String to;
        private String label;
        private boolean userTriggerable;
        private String exception;
        private Map<String, Object> when;
        private TimerDef timer;
        private List<Map<String, Object>> effects = List.of();
        
        /** 
         * The semantic signal to emit when this transition occurs.
         * Maps to the Business Flow events in Dynatrace.
         */
        private SignalDef signal;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class SignalDef {
        private String eventType;    // e.g. "passenger.boarded"
        private String correlationId; // e.g. "passenger.id"
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class TimerDef {
        private Double minSeconds;
        private Double maxSeconds;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class LinkOnCreateDef {
        private Map<String, Object> query;
        private String strategy;
        private boolean required;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class ComputedDef {
        private PositionDef position;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class PositionDef {
        private String type; // "point2d"
        private String interpolation; // linear | easeInOut
        // state -> [{x,y}...], or a route token ("route" | "reverse" | "start" | "end")
        // resolved against `routes[<pathField value>]`. Positions are computed by
        // movement-service, not here, so this stays untyped: a typed List would
        // fail to deserialize a token and crash startup.
        private Map<String, Object> waypoints;
        private String pathField;
        private Map<String, Object> routes;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class Waypoint {
        private double x;
        private double y;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class GeneratorDef {
        private String strategy; // simpleSteadyState | periodicHistoryBackfill
        private Long intervalMs;
        private Integer maxActive;
        private Map<String, Object> fields = Map.of();
        private String ownerEntityType;
        private String ownerField;
        private String periodField;
        private String periodFrequency;
        private BackfillDef backfill;
        private AmountRangeDef amount;
        private Integer dueDays;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class BackfillDef {
        private int minPeriods;
        private int maxPeriods;
        private int outstandingMin;
        private int outstandingMax;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class AmountRangeDef {
        private long minCents;
        private long maxCents;
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class TriggersDef {
        private List<KafkaTriggerDef> kafka = List.of();
    }

    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class KafkaTriggerDef {
        private String topic;
        private Map<String, Object> fieldMapping = Map.of();
    }
}
