package com.meridian.workflow.domain;

import jakarta.persistence.Entity;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.ClassPathScanningCandidateComponentProvider;
import org.springframework.core.type.filter.AnnotationTypeFilter;

import java.lang.annotation.Annotation;
import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * JPA allows at most ONE callback method per lifecycle annotation per entity
 * class. Phase 2 added a second {@code @PrePersist} (stampIndustry) next to the
 * existing onCreate() in all four workflow entities; Hibernate rejects the
 * duplicate at EntityManagerFactory bootstrap, so workflow-service
 * CrashLoopBackOffs before serving anything. Unit tests that never build an
 * EntityManagerFactory cannot catch this -- this contract test scans every
 * @Entity in the domain package reflectively so a future entity cannot
 * reintroduce the duplicate.
 */
class EntityLifecycleCallbackContractTest {

    private static final Class<? extends Annotation>[] LIFECYCLE = new Class[]{
            jakarta.persistence.PrePersist.class,
            jakarta.persistence.PostPersist.class,
            jakarta.persistence.PreUpdate.class,
            jakarta.persistence.PostUpdate.class,
            jakarta.persistence.PreRemove.class,
            jakarta.persistence.PostRemove.class,
    };

    @Test
    void everyEntityHasAtMostOneMethodPerLifecycleCallback() throws Exception {
        ClassPathScanningCandidateComponentProvider scanner =
                new ClassPathScanningCandidateComponentProvider(false);
        scanner.addIncludeFilter(new AnnotationTypeFilter(Entity.class));

        var candidates = scanner.findCandidateComponents("com.meridian.workflow.domain");
        assertFalse(candidates.isEmpty(), "scanner found no @Entity classes in com.meridian.workflow.domain");

        for (var candidate : candidates) {
            Class<?> entityClass = Class.forName(candidate.getBeanClassName());
            Map<String, Integer> counts = new LinkedHashMap<>();
            for (Method m : entityClass.getDeclaredMethods()) {
                for (Class<? extends Annotation> lifecycle : LIFECYCLE) {
                    if (m.isAnnotationPresent(lifecycle)) {
                        counts.merge(lifecycle.getSimpleName(), 1, Integer::sum);
                    }
                }
            }
            for (var entry : counts.entrySet()) {
                assertTrue(entry.getValue() <= 1,
                        entityClass.getSimpleName() + " declares " + entry.getValue()
                                + " methods annotated @" + entry.getKey()
                                + "; JPA allows at most one callback method per annotation per entity");
            }
        }
    }
}
