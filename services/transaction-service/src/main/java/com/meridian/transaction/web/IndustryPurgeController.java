package com.meridian.transaction.web;

import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * FR-5.6 / AC-6: purge one industry's business rows when demo-control removes
 * that industry. In-cluster only (NetworkPolicy), the same trust model as the
 * fault agent's /admin routes. Idempotent and retried by the caller: purging
 * an unknown industry deletes zero rows and still returns 200.
 */
@RestController
@RequestMapping("/internal/industries")
public class IndustryPurgeController {

    /** The Flyway schema this service owns (application.yml: spring.flyway.schemas). */
    static final String SCHEMA = "transaction";

    private static final Pattern INDUSTRY_ID = Pattern.compile("[a-z0-9][a-z0-9_-]{0,63}");

    private final JdbcTemplate jdbc;
    // R1(b): the per-install internal purge secret (deploy.sh-generated Secret,
    // Helm-injected). Fail closed: unset secret => every purge is rejected.
    private final String internalSecret;
    private final String defaultIndustryId;

    public IndustryPurgeController(JdbcTemplate jdbc,
            @org.springframework.beans.factory.annotation.Value("${INDUSTRY_ID:}") String defaultIndustryId,
            @org.springframework.beans.factory.annotation.Value("${meridian.internal-secret:}") String internalSecret) {
        this.jdbc = jdbc;
        this.defaultIndustryId = defaultIndustryId;
        this.internalSecret = internalSecret;
    }

    @DeleteMapping("/{industryId}/purge")
    @Transactional
    public ResponseEntity<Map<String, Object>> purge(
            @PathVariable("industryId") String industryId,
            @org.springframework.web.bind.annotation.RequestHeader(value = "X-Meridian-Internal-Secret", required = false) String secret) {
        if (internalSecret.isEmpty() || secret == null
                || !java.security.MessageDigest.isEqual(secret.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                        internalSecret.getBytes(java.nio.charset.StandardCharsets.UTF_8))) {
            return ResponseEntity.status(401).body(Map.of("error", "unauthorized"));
        }
        if (industryId == null || !INDUSTRY_ID.matcher(industryId).matches()) {
            return ResponseEntity.badRequest().body(Map.of("error", "invalid industry id"));
        }
        if ("global".equals(industryId) || industryId.equals(defaultIndustryId)) {
            // FR-5.11/AC-6: the install-time default industry and the global
            // namespace are not purgeable -- removing the baseline would brick
            // every untagged write path.
            return ResponseEntity.badRequest().body(Map.of("error", "default/global industry cannot be purged"));
        }
        Map<String, Object> deleted = new LinkedHashMap<>();
        long total = 0;
        for (String table : deleteOrder()) {
            int n = jdbc.update("DELETE FROM \"" + SCHEMA + "\".\"" + table + "\" WHERE industry_id = ?", industryId);
            deleted.put(table, n);
            total += n;
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("industry_id", industryId);
        body.put("schema", SCHEMA);
        body.put("deleted", deleted);
        body.put("total", total);
        return ResponseEntity.ok(body);
    }

    /**
     * Tables in {@link #SCHEMA} carrying an industry_id column, ordered so FK
     * children are deleted before their parents (pg_constraint topological
     * order; a cycle falls back to alphabetical, which retries converge).
     */
    private List<String> deleteOrder() {
        List<String> tables = new ArrayList<>();
        for (Map<String, Object> row : jdbc.queryForList(
                "SELECT table_name FROM information_schema.columns"
                        + " WHERE table_schema = ? AND column_name = 'industry_id'",
                SCHEMA)) {
            Object name = row.get("table_name");
            if (name != null) {
                tables.add(name.toString().toLowerCase(Locale.ROOT));
            }
        }
        Collections.sort(tables);
        if (tables.size() < 2) {
            return tables;
        }
        Set<String> inSchema = new LinkedHashSet<>(tables);
        Map<String, Set<String>> precedes = new LinkedHashMap<>();
        Map<String, Integer> indegree = new LinkedHashMap<>();
        for (String t : tables) {
            precedes.put(t, new LinkedHashSet<>());
            indegree.put(t, 0);
        }
        for (Map<String, Object> row : jdbc.queryForList(
                "SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent"
                        + " FROM pg_constraint c WHERE c.contype = 'f'"
                        + " AND c.connamespace = ?::regnamespace",
                SCHEMA)) {
            String child = unqualify(row.get("child"));
            String parent = unqualify(row.get("parent"));
            if (inSchema.contains(child) && inSchema.contains(parent) && !child.equals(parent)
                    && precedes.get(child).add(parent)) {
                indegree.merge(parent, 1, Integer::sum);
            }
        }
        Deque<String> ready = new ArrayDeque<>();
        for (String t : tables) {
            if (indegree.get(t) == 0) {
                ready.add(t);
            }
        }
        List<String> ordered = new ArrayList<>();
        while (!ready.isEmpty()) {
            String t = ready.pop();
            ordered.add(t);
            for (String next : precedes.get(t)) {
                if (indegree.merge(next, -1, Integer::sum) == 0) {
                    ready.add(next);
                }
            }
        }
        if (ordered.size() < tables.size()) {
            for (String t : tables) {
                if (!ordered.contains(t)) {
                    ordered.add(t);
                }
            }
        }
        return ordered;
    }

    /** regclass::text may be schema-qualified or not, depending on search_path. */
    private static String unqualify(Object name) {
        String s = name == null ? "" : name.toString().toLowerCase(Locale.ROOT);
        int dot = s.lastIndexOf('.');
        return dot >= 0 ? s.substring(dot + 1) : s;
    }
}
