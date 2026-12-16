package com.meridian.entityengine.web;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.http.ResponseEntity;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

/** FR-5.6: purge deletes every industry_id-bearing table of the schema, FK children first. */
class IndustryPurgeControllerTest {

    private static final String SECRET = "s3cret";
    private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
    private final IndustryPurgeController controller = new IndustryPurgeController(jdbc, SECRET);

    @Test
    void badIndustryIdIsRejectedWithoutTouchingTheDb() {
        ResponseEntity<Map<String, Object>> res = controller.purge("Not Valid!", SECRET);
        assertEquals(400, res.getStatusCode().value());
        verifyNoInteractions(jdbc);
    }

    @Test
    void globalIsRejectedWithoutTouchingTheDb() {
        ResponseEntity<Map<String, Object>> res = controller.purge("global", SECRET);
        assertEquals(400, res.getStatusCode().value());
        verifyNoInteractions(jdbc);
    }

    @Test
    void wrongSecretIsRejectedWithoutTouchingTheDb() {
        ResponseEntity<Map<String, Object>> res = controller.purge("city", "nope");
        assertEquals(401, res.getStatusCode().value());
        verifyNoInteractions(jdbc);
    }

    @Test
    void purgeDeletesAllTablesAndTotals() {

        when(jdbc.queryForList(anyString(), any(Object[].class))).thenAnswer(inv -> {
            String sql = inv.getArgument(0);
            if (sql.contains("information_schema")) {
                return List.of(Map.of("table_name", "entity_event"), Map.of("table_name", "entity"));
            }
            return List.of(Map.of("child", "entities.entity_event", "parent", "entities.entity"));
        });
        when(jdbc.update(anyString(), any(Object[].class))).thenReturn(2);
        ResponseEntity<Map<String, Object>> res = controller.purge("city", SECRET);
        assertEquals(200, res.getStatusCode().value());
        @SuppressWarnings("unchecked")
        Map<String, Object> body = res.getBody();
        assertNotNull(body);
        assertEquals("city", body.get("industry_id"));
        assertEquals(IndustryPurgeController.SCHEMA, body.get("schema"));
        assertEquals(4L, body.get("total"));
    }
}
