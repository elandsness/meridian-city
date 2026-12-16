package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.config.EntityEngineProperties;
import com.meridian.entityengine.repository.EntityRecordRepository;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * FR-5.6 OPTION A: seedBaseline tops each simpleSteadyState generator type up to
 * its configured maxActive -- count-based convergence means re-seeding never
 * duplicates (a no-op once the live count reaches maxActive).
 */
class TransitionSchedulerSeedTest {

    private final EntityConfigLoader configLoader = mock(EntityConfigLoader.class);
    private final EntityEngineService service = mock(EntityEngineService.class);
    private final EntityRecordRepository repository = mock(EntityRecordRepository.class);
    private final TransitionScheduler scheduler = new TransitionScheduler(configLoader, service, repository,
            mock(EntityEngineProperties.class), mock(EntityFactory.class), mock(EntityKafkaPublisher.class));

    private static EntityDefinition genDef(String strategy, Integer maxActive) {
        EntityDefinition def = new EntityDefinition();
        if (strategy != null) {
            EntityDefinition.GeneratorDef gen = new EntityDefinition.GeneratorDef();
            gen.setStrategy(strategy);
            gen.setMaxActive(maxActive);
            def.setGenerator(gen);
        }
        return def;
    }

    @Test
    void seedsEachGeneratorTypeUpToMaxActive() {
        when(configLoader.allFor("airport")).thenReturn(Map.of(
                "flight", genDef("simpleSteadyState", 5),
                "bill", genDef("periodicHistoryBackfill", null), // skipped: separate cadence
                "staticType", genDef(null, null)));               // skipped: no generator
        when(repository.countByIndustryIdAndEntityTypeAndStateNotIn(eq("airport"), eq("flight"), any())).thenReturn(0L);
        Map<String, Integer> seeded = scheduler.seedBaseline("airport");
        assertEquals(Map.of("flight", 5), seeded);
        verify(service, times(5)).create(eq("flight"), any());
        verify(service, never()).create(eq("bill"), any());
        verify(service, never()).create(eq("staticType"), any());
    }

    @Test
    void reSeedingNeverDuplicates() {
        when(configLoader.allFor("airport")).thenReturn(Map.of("flight", genDef("simpleSteadyState", 5)));
        when(repository.countByIndustryIdAndEntityTypeAndStateNotIn(eq("airport"), eq("flight"), any())).thenReturn(5L);
        Map<String, Integer> seeded = scheduler.seedBaseline("airport");
        assertEquals(Map.of("flight", 0), seeded);
        verify(service, never()).create(eq("flight"), any());
    }
}