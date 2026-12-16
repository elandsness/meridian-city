package com.meridian.entityengine.web;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.service.TransitionScheduler;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * FR-5.6 OPTION A: upload seeding -- demo-control POSTs here after a successful
 * upload/provision; this service idempotently creates its baseline entities for
 * the industry from the active config (industry-scoped). In-cluster only
 * (NetworkPolicy), the same trust model as the purge endpoint. Re-seeding never
 * duplicates: the generator top-up converges on the configured maxActive.
 *
 * An industry the feed has not propagated yet answers 404, so demo-control's
 * durable seed queue retries until this service actually knows it.
 */
@RestController
@RequestMapping("/internal/industries")
public class IndustrySeedController {

    private static final Pattern INDUSTRY_ID = Pattern.compile("[a-z0-9][a-z0-9_-]{0,63}");

    private final TransitionScheduler scheduler;
    private final EntityConfigLoader configLoader;
    // R1(b): the per-install internal secret (deploy.sh-generated Secret,
    // Helm-injected). Fail closed: unset secret => every seed is rejected.
    private final String internalSecret;
    private final String defaultIndustryId;

    public IndustrySeedController(TransitionScheduler scheduler,
            EntityConfigLoader configLoader,
            @org.springframework.beans.factory.annotation.Value("${INDUSTRY_ID:}") String defaultIndustryId,
            @org.springframework.beans.factory.annotation.Value("${meridian.internal-secret:}") String internalSecret) {
        this.scheduler = scheduler;
        this.configLoader = configLoader;
        this.defaultIndustryId = defaultIndustryId;
        this.internalSecret = internalSecret;
    }

    @PostMapping("/{industryId}/seed")
    public ResponseEntity<Map<String, Object>> seed(
            @PathVariable("industryId") String industryId,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Meridian-Internal-Secret", required = false) String secret) {
        if (internalSecret.isEmpty() || secret == null
                || !MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8),
                        internalSecret.getBytes(StandardCharsets.UTF_8))) {
            return ResponseEntity.status(401).body(Map.of("error", "unauthorized"));
        }
        if (industryId == null || !INDUSTRY_ID.matcher(industryId).matches()) {
            return ResponseEntity.badRequest().body(Map.of("error", "invalid industry id"));
        }
        if ("global".equals(industryId)) {
            return ResponseEntity.badRequest().body(Map.of("error", "global is not an industry"));
        }
        Map<String, Integer> seeded = scheduler.seedBaseline(industryId);
        long total = 0;
        for (Integer n : seeded.values()) total += n;
        if (total == 0 && !configLoader.loadedIndustries().contains(industryId)
                && !industryId.equals(defaultIndustryId)) {
            // Feed not propagated yet -- 404 so the caller's durable queue
            // retries until this service knows the industry.
            return ResponseEntity.status(404).body(Map.of("error", "industry unknown"));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("industry_id", industryId);
        body.put("seeded", seeded);
        body.put("total", total);
        return ResponseEntity.ok(body);
    }
}