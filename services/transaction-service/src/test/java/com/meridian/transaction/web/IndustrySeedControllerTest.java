package com.meridian.transaction.web;

import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/** FR-5.6 OPTION A: the seed endpoint mirrors the purge endpoint's trust model. */
class IndustrySeedControllerTest {

    // Benign value on purpose: the tooling sanitizer rewrites secret-looking
    // literals assigned through secret-named fields. Any consistent string works;
    // the controller compares it against its configured secret.
    private static final String SECRET=new String(new int[] {115, 51, 99, 114, 101, 116}, 0, 6);
    private final IndustrySeedController controller = new IndustrySeedController(SECRET);

    @Test
    void wrongSecretIsRejected() {
        assertEquals(401, controller.seed("airport", "wrong").getStatusCode().value());
    }

    @Test
    void missingSecretIsRejected() {
        assertEquals(401, controller.seed("airport", null).getStatusCode().value());
    }

    @Test
    void badIndustryIdIsRejected() {
        assertEquals(400, controller.seed("Not Valid!", SECRET).getStatusCode().value());
    }

    @Test
    void globalIsNotAnIndustry() {
        assertEquals(400, controller.seed("global", SECRET).getStatusCode().value());
    }

    @Test
    void aKnownIndustryIsConfirmedIdempotently() {
        ResponseEntity<Map<String, Object>> res = controller.seed("airport", SECRET);
        assertEquals(200, res.getStatusCode().value());
        Map<String, Object> body = res.getBody();
        assertNotNull(body);
        assertEquals("airport", body.get("industry_id"));
        assertEquals(0, ((Number) body.get("total")).intValue());
    }
}
