package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class EntityKafkaPublisherTest {

    private final EntityKafkaPublisher publisher = new EntityKafkaPublisher(null, null, "entity.events");

    @Test
    void renderSubstitutesFieldsAndLeavesUnknownEmpty() {
        Map<String, Object> vars = Map.of("period", "2026-Q3", "id", "w-1");
        assertEquals("2026-Q3 widget w-1 due", EntityKafkaPublisher.render("{period} widget {id} {missing} due", vars));
        assertEquals("costs $1 \\ ok", EntityKafkaPublisher.render("costs $1 \\ ok", vars));
    }

    @Test
    void payloadUsesConfiguredCopyAndOwnerField() {
        EntityDefinition def = new EntityDefinition();
        def.setDisplayName("Widget");
        EntityDefinition.GeneratorDef gen = new EntityDefinition.GeneratorDef();
        gen.setOwnerField("holder_id");
        def.setGenerator(gen);
        EntityDefinition.StateDef state = new EntityDefinition.StateDef();
        state.setLabel("Shipped");
        state.setTone("green");
        EntityDefinition.NotificationDef n = new EntityDefinition.NotificationDef();
        n.setTitle("{display_name} on its way");
        n.setBody("{display_name} {id} ({color}) is {state_label}.");
        state.setNotification(n);

        EntityRecord rec = EntityRecord.create("widget", "w", "shipped");
        rec.setField("holder_id", "owner-7");
        rec.setField("color", "red");
        rec.setIndustryId("city");

        Map<String, Object> p = publisher.buildPayload(rec, def, state);
        assertEquals("widget.shipped", p.get("event_type"));
        assertEquals("owner-7", p.get("owner_id"));
        assertEquals("city", p.get("industry_id"));
        assertEquals("Widget on its way", p.get("title"));
        assertEquals("Widget " + rec.getId() + " (red) is Shipped.", p.get("body"));
        assertEquals("green", p.get("tone"));
    }

    @Test
    void defaultCopyWhenOnlyNotifyIsSet() {
        EntityDefinition def = new EntityDefinition();
        def.setDisplayName("Permit");
        EntityDefinition.StateDef state = new EntityDefinition.StateDef();
        state.setLabel("Issued");
        state.setNotify(true);
        assertTrue(state.notifies());

        EntityRecord rec = EntityRecord.create("permit", "p", "issued");
        Map<String, Object> p = publisher.buildPayload(rec, def, state);
        assertEquals("Permit: Issued", p.get("title"));
        assertNull(p.get("owner_id"));
    }

    @Test
    void stateWithoutNotifyOrNotificationDoesNotNotify() {
        assertFalse(new EntityDefinition.StateDef().notifies());
    }
}
