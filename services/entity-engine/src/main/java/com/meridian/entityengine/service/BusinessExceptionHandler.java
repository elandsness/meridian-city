package com.meridian.entityengine.service;

import com.meridian.faultagent.FaultSpec;
import com.meridian.faultagent.FaultSpecHandler;
import org.springframework.stereotype.Component;

import java.util.*;

/**
 * Plugs entity-engine's {@code business_exception} fault type into the uniform fault agent
 * (libs/fault-agent): each accepted spec activates its named exceptions (or {@code "*"}) in
 * {@link BusinessExceptionRegistry} at the spec's rate, salted by its failure id so flow
 * selection stays deterministic per flow instance.
 */
@Component
public class BusinessExceptionHandler implements FaultSpecHandler {

    public static final String TYPE = "business_exception";

    private final BusinessExceptionRegistry registry;

    public BusinessExceptionHandler(BusinessExceptionRegistry registry) {
        this.registry = registry;
    }

    @Override
    public Set<String> types() {
        return Set.of(TYPE);
    }

    @Override
    public String validate(FaultSpec spec) {
        return exceptionNames(spec.getParams()).isEmpty()
                ? "business_exception requires params.exceptions (list of names or \"*\")" : null;
    }

    @Override
    public void apply(List<FaultSpec> specs, int leaseSeconds) {
        Map<String, BusinessExceptionRegistry.ExceptionState> byName = new HashMap<>();
        for (FaultSpec spec : specs) {
            Object saltParam = spec.getParams().get("salt");
            String salt = saltParam != null ? String.valueOf(saltParam)
                    : (spec.getFailureId() != null ? spec.getFailureId() : spec.getId());
            for (String name : exceptionNames(spec.getParams())) {
                byName.put(name, new BusinessExceptionRegistry.ExceptionState(spec.getRate(), salt, spec.getId()));
            }
        }
        registry.replaceAll(byName, leaseSeconds);
    }

    @Override
    public void clear() {
        registry.clear();
    }

    /** {@code params.exceptions}: list of names, a single name, or "*". Legacy singular {@code exception} tolerated. */
    static List<String> exceptionNames(Map<String, Object> params) {
        if (params == null) return List.of();
        Object raw = params.containsKey("exceptions") ? params.get("exceptions") : params.get("exception");
        List<String> names = new ArrayList<>();
        if (raw instanceof Collection<?> c) {
            for (Object o : c) if (o != null && !String.valueOf(o).isBlank()) names.add(String.valueOf(o));
        } else if (raw != null && !String.valueOf(raw).isBlank()) {
            names.add(String.valueOf(raw));
        }
        return names;
    }
}
