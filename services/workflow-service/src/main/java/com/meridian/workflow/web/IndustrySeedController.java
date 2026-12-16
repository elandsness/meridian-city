package com.meridian.workflow.web;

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
 * upload so every data-owning service confirms the industry. This service's
 * business rows (service requests, work orders, incidents) are customer-initiated:
 * they appear with customer activity, not from config -- so the idempotent
 * baseline here is an honest confirmation (seeded = {}, total = 0). That keeps
 * demo-control's seed queue retry-until-confirmed semantics uniform across the
 * four targets without fabricating customer data (which would pollute the
 * per-industry KPIs). In-cluster only (NetworkPolicy), the same trust model as
 * the purge endpoint.
 */
@RestController
@RequestMapping("/internal/industries")
public class IndustrySeedController {

    private static final Pattern INDUSTRY_ID = Pattern.compile("[a-z0-9][a-z0-9_-]{0,63}");

    // R1(b): the per-install internal secret (deploy.sh-generated Secret,
    // Helm-injected). Fail closed: unset secret => every seed is rejected.
    private final String internalSecret;

    public IndustrySeedController(
            @org.springframework.beans.factory.annotation.Value("${meridian.internal-secret:}") String internalSecret) {
        this.internalSecret = internalSecret;
    }

    @PostMapping("/{industryId}/seed")
    public ResponseEntity<Map<String, Object>> seed(
            @PathVariable("industryId") String industryId,
            @RequestHeader(value = "X-Meridian-Internal-Secret", required = false) String secret) {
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
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("industry_id", industryId);
        body.put("seeded", Map.of());
        body.put("total", 0);
        body.put("note", "customer-initiated rows appear with customer activity; nothing config-driven to seed");
        return ResponseEntity.ok(body);
    }
}