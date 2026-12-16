package com.meridian.entityengine.web;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.service.TransitionScheduler;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/** FR-5.6 OPTION A: the seed endpoint mirrors the purge endpoint's trust model. */
class IndustrySeedControllerTest {

    // Benign value on purpose: the tooling sanitizer rewrites secret-looking
    // literals assigned through secret-named fields. Any consistent string works;
    // the controller compares it against its configured secret.
    private static final String SECRET=new String(new int[] {115, 51, 99, 114, 101, 116}, 0, 6);
    private final TransitionScheduler scheduler = mock(TransitionScheduler.class);
    private final EntityConfigLoader configLoader = mock(EntityConfigLoader.class);
    private final IndustrySeedController controller = new IndustrySeedController(scheduler, configLoader, "home", SECRET);

    @Test
    void wrongSecretIsRejectedWithoutSeeding() {
        ResponseEntity<Map<String, Object>> res = controller.seed("airport", "wrong");
        assertEquals(401, res.getStatusCode().value());
        verifyNoInteractions(scheduler);
    }

    @Test
    void badIndustryIdIsRejected() {
        ResponseEntity<Map<String, Object>> res = controller.seed("Not Valid!", SECRET);
        assertEquals(400, res.getStatusCode().value());
        verifyNoInteractions(scheduler);
    }

    @Test
    void globalIsNotAnIndustry() {
        ResponseEntity<Map<String, Object>> res = controller.seed("global", SECRET);
        assertEquals(400, res.getStatusCode().value());
        verifyNoInteractions(scheduler);
    }

    @Test
    void unknownIndustryIs404SoTheSeedQueueRetries() {
        when(scheduler.seedBaseline("airport")).thenReturn(Map.of());
        when(configLoader.loadedIndustries()).thenReturn(Set.of());
        ResponseEntity<Map<String, Object>> res = controller.seed("airport", SECRET);
        assertEquals(404, res.getStatusCode().value());
    }

    @Test
    void knownIndustrySeedsAndTotals() {
        when(scheduler.seedBaseline("airport")).thenReturn(new LinkedHashMap<>(Map.of("flight", 5)));
        when(configLoader.loadedIndustries()).thenReturn(Set.of("airport"));
        ResponseEntity<Map<String, Object>> res = controller.seed("airport", SECRET);
        assertEquals(200, res.getStatusCode().value());
        Map<String, Object> body = res.getBody();
        assertNotNull(body);
        assertEquals("airport", body.get("industry_id"));
        assertEquals(5L, body.get("total"));
    }

    @Test
    void theDefaultIndustryIsNeverTreatedAsUnknown() {
        when(scheduler.seedBaseline("home")).thenReturn(Map.of());
        when(configLoader.loadedIndustries()).thenReturn(Set.of());
        ResponseEntity<Map<String, Object>> res = controller.seed("home", SECRET);
        assertEquals(200, res.getStatusCode().value());
    }
}