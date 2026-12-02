// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/PathGlob.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Route globs for {@code match.route}: {@code *} = exactly one path segment,
 * {@code **} = any depth (including none). Anchored; everything else is literal.
 * Examples: {@code /api/v1/bills/**} matches {@code /api/v1/bills} and
 * {@code /api/v1/bills/1/pay}; {@code /api/v1/*} matches {@code /api/v1/x} only.
 */
public final class PathGlob {

    private static final Map<String, Pattern> CACHE = new ConcurrentHashMap<>();

    private PathGlob() { }

    public static boolean matches(String glob, String path) {
        if (glob == null || glob.isBlank()) return true;
        if (path == null) return false;
        return CACHE.computeIfAbsent(glob, PathGlob::compile).matcher(path).matches();
    }

    static Pattern compile(String glob) {
        StringBuilder re = new StringBuilder("^");
        int i = 0;
        while (i < glob.length()) {
            char c = glob.charAt(i);
            if (c == '*') {
                boolean doubleStar = i + 1 < glob.length() && glob.charAt(i + 1) == '*';
                if (doubleStar) {
                    // "/**" also matches the bare prefix: /a/** matches /a
                    if (re.length() > 1 && re.charAt(re.length() - 1) == '/') {
                        re.setLength(re.length() - 1);
                        re.append("(?:/.*)?");
                    } else {
                        re.append(".*");
                    }
                    i += 2;
                } else {
                    re.append("[^/]+");
                    i += 1;
                }
            } else {
                if ("\\.[]{}()<>+-=!?^$|".indexOf(c) >= 0) re.append('\\');
                re.append(c);
                i += 1;
            }
        }
        // Tolerate a trailing slash on the request path.
        re.append("/?$");
        return Pattern.compile(re.toString());
    }
}
