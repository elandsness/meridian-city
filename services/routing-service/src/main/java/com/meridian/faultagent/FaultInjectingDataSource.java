// GENERATED from libs/fault-agent/java/src/main/java/com/meridian/faultagent/FaultInjectingDataSource.java -- edit there, then run scripts/sync-fault-agent.sh
package com.meridian.faultagent;

import javax.sql.DataSource;
import java.io.PrintWriter;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.*;
import java.util.function.Supplier;
import java.util.logging.Logger;

/**
 * Real database faults, so Dynatrace shows a failing DB call / pool timeout rather
 * than an application exception:
 * <ul>
 *   <li>{@code db_error}: before the real statement runs, a genuinely failing statement
 *       ({@value #FAULT_SQL}) is executed on the same connection and the driver's own
 *       exception (Postgres 42P01, "relation ... does not exist") propagates.</li>
 *   <li>{@code db_unavailable}: connection acquisition waits {@code params.timeout_ms}
 *       (default 3000) and then fails like an exhausted pool.</li>
 * </ul>
 * Wraps the application DataSource (see {@link FaultAgentConfiguration}); unwrap/isWrapperFor
 * delegate so pool metrics and health checks still see the real pool.
 */
public class FaultInjectingDataSource implements DataSource {

    public static final String FAULT_SQL = "SELECT 1 FROM meridian_fault_injected_relation";

    private static volatile boolean anyCreated;

    private final DataSource target;
    private final Supplier<FaultRegistry> registry;

    public FaultInjectingDataSource(DataSource target, Supplier<FaultRegistry> registry) {
        this.target = target;
        this.registry = registry;
        anyCreated = true;
    }

    /** True once any DataSource in this JVM has been wrapped (enables the DB fault types). */
    public static boolean anyCreated() { return anyCreated; }

    public DataSource getTarget() { return target; }

    private FaultSpec firstApplying(String type) {
        FaultRegistry r = registry.get();
        if (r == null) return null;
        FaultContext ctx = FaultContext.current();
        if (ctx != null && FaultMatcher.isExcludedPath(ctx.path())) return null;
        for (FaultSpec spec : r.active(type)) if (FaultMatcher.applies(spec, ctx)) return spec;
        return null;
    }

    private void maybeUnavailable() throws SQLException {
        FaultSpec spec = firstApplying("db_unavailable");
        if (spec == null) return;
        long timeout = Math.max(0, spec.longParam("timeout_ms", 3000));
        FaultInjectionFilter.sleep(timeout);
        throw new SQLTransientConnectionException(
                "HikariPool-1 - Connection is not available, request timed out after " + timeout + "ms.", "08001");
    }

    @Override
    public Connection getConnection() throws SQLException {
        maybeUnavailable();
        return wrap(target.getConnection());
    }

    @Override
    public Connection getConnection(String username, String password) throws SQLException {
        maybeUnavailable();
        return wrap(target.getConnection(username, password));
    }

    private Connection wrap(Connection real) {
        return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class},
                new ConnectionHandler(real));
    }

    private final class ConnectionHandler implements InvocationHandler {
        private final Connection real;

        ConnectionHandler(Connection real) { this.real = real; }

        @Override
        public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
            Object result = invokeTarget(real, method, args);
            String name = method.getName();
            if (result instanceof Statement stmt
                    && (name.equals("createStatement") || name.equals("prepareStatement") || name.equals("prepareCall"))) {
                Class<?> iface = result instanceof CallableStatement ? CallableStatement.class
                        : result instanceof PreparedStatement ? PreparedStatement.class : Statement.class;
                return Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{iface},
                        new StatementHandler(stmt, real));
            }
            return result;
        }
    }

    private final class StatementHandler implements InvocationHandler {
        private final Statement real;
        private final Connection connection;

        StatementHandler(Statement real, Connection connection) {
            this.real = real;
            this.connection = connection;
        }

        @Override
        public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
            if (method.getName().startsWith("execute") && firstApplying("db_error") != null) {
                // Let the database itself raise the error (42P01), on the same connection.
                try (Statement failing = connection.createStatement()) {
                    failing.execute(FAULT_SQL);
                }
                throw new SQLSyntaxErrorException("relation \"meridian_fault_injected_relation\" does not exist", "42P01");
            }
            return invokeTarget(real, method, args);
        }
    }

    private static Object invokeTarget(Object target, Method method, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException e) {
            throw e.getCause();
        }
    }

    // ----- plain delegation -----

    @Override public PrintWriter getLogWriter() throws SQLException { return target.getLogWriter(); }
    @Override public void setLogWriter(PrintWriter out) throws SQLException { target.setLogWriter(out); }
    @Override public void setLoginTimeout(int seconds) throws SQLException { target.setLoginTimeout(seconds); }
    @Override public int getLoginTimeout() throws SQLException { return target.getLoginTimeout(); }
    @Override public Logger getParentLogger() throws SQLFeatureNotSupportedException { return target.getParentLogger(); }

    @Override
    public <T> T unwrap(Class<T> iface) throws SQLException {
        if (iface.isInstance(target)) return iface.cast(target);
        return target.unwrap(iface);
    }

    @Override
    public boolean isWrapperFor(Class<?> iface) throws SQLException {
        return iface.isInstance(target) || target.isWrapperFor(iface);
    }
}
