package com.meridian.entityengine.config;

import com.meridian.entityengine.service.FaultAgent;
import lombok.RequiredArgsConstructor;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.Random;

@Aspect
@Component
@RequiredArgsConstructor
public class DbFaultAspect {

    private final FaultAgent faultAgent;
    private final Random random = new Random();

    @Around("execution(* com.meridian.entityengine.repository..*(..))")
    public Object injectDbFault(ProceedingJoinPoint joinPoint) throws Throwable {
        if (!faultAgent.isLeaseActive()) {
            return joinPoint.proceed();
        }

        for (FaultAgent.Fault f : faultAgent.getActiveFaults().values()) {
            if ("db_error".equals(f.getType()) && shouldApplyDbFault(f)) {
                throw new RuntimeException("Fault Injection: Database Error");
            }
            if ("db_unavailable".equals(f.getType()) && shouldApplyDbFault(f)) {
                throw new RuntimeException("Fault Injection: Database Unavailable (Connection Timeout)");
            }
        }

        return joinPoint.proceed();
    }

    private boolean shouldApplyDbFault(FaultAgent.Fault f) {
        if (random.nextDouble() >= f.getRate()) return false;
        
        Map<String, Object> match = f.getMatch();
        if (match == null) return true;
        
        // DB faults only apply if there is no route specified (meaning it's for all DB work)
        if (match.containsKey("route")) return false;
        
        return true;
    }
}
