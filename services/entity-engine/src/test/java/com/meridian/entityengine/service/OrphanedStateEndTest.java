package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityEventRecordRepository;
import com.meridian.entityengine.repository.EntityRecordRepository;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * FR-6.6 (PR 201 review): replacing an industry config can retire states that
 * live entities still sit in. advanceIfDue must END such entities (terminal
 * state, next_transition_at cleared, one save) -- not re-save them every tick
 * forever via the transition==null path.
 */
class OrphanedStateEndTest {

    private static EntityDefinition defWith(String activeState, String terminalState) {
        EntityDefinition def = mock(EntityDefinition.class);
        Map<String, EntityDefinition.StateDef> states = new LinkedHashMap<>();
        EntityDefinition.StateDef active = mock(EntityDefinition.StateDef.class);
        EntityDefinition.StateDef terminal = mock(EntityDefinition.StateDef.class);
        when(terminal.isTerminal()).thenReturn(true);
        states.put(activeState, active);
        states.put(terminalState, terminal);
        when(def.getStates()).thenReturn(states);
        return def;
    }

    @Test
    void retiredStateEndsTheEntityExactlyOnce() {
        EntityRecordRepository repository = mock(EntityRecordRepository.class);
        EntityEventRecordRepository eventRepository = mock(EntityEventRecordRepository.class);
        EntityConfigLoader configLoader = mock(EntityConfigLoader.class);
        TransitionEvaluator evaluator = mock(TransitionEvaluator.class);
        EntityDefinition def = defWith("active", "done");
        when(configLoader.require("widget")).thenReturn(def);

        EntityEngineService service = new EntityEngineService(repository, eventRepository, configLoader, evaluator,
                mock(EffectExecutor.class), mock(EntityEventLogger.class), mock(EntityKafkaPublisher.class),
                mock(EntityFactory.class));

        EntityRecord record = new EntityRecord();
        record.setId("w-1");
        record.setState("retired"); // state the replaced config no longer has
        record.setNextTransitionAt(java.time.OffsetDateTime.now().minusMinutes(1));

        service.advanceIfDue("widget", record);

        assertEquals("done", record.getState());
        assertNull(record.getNextTransitionAt());
        verify(repository, times(1)).save(record);
        verifyNoInteractions(evaluator); // ended before any transition lookup
    }

    @Test
    void stateStillInTheConfigIsNotEnded() {
        EntityRecordRepository repository = mock(EntityRecordRepository.class);
        EntityConfigLoader configLoader = mock(EntityConfigLoader.class);
        TransitionEvaluator evaluator = mock(TransitionEvaluator.class);
        EntityDefinition def = defWith("active", "done");
        when(configLoader.require("widget")).thenReturn(def);
        when(evaluator.findMatchingTransition(any(), any())).thenReturn(null);

        EntityEngineService service = new EntityEngineService(repository,
                mock(EntityEventRecordRepository.class), configLoader, evaluator,
                mock(EffectExecutor.class), mock(EntityEventLogger.class), mock(EntityKafkaPublisher.class),
                mock(EntityFactory.class));

        EntityRecord record = new EntityRecord();
        record.setId("w-2");
        record.setState("active");
        record.setNextTransitionAt(java.time.OffsetDateTime.now().minusMinutes(1));

        service.advanceIfDue("widget", record);

        assertEquals("active", record.getState()); // untouched state, re-check path
        verify(evaluator, times(1)).findMatchingTransition(any(), any());
    }
}