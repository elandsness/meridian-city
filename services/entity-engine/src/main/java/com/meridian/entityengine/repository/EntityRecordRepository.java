package com.meridian.entityengine.repository;

import com.meridian.entityengine.domain.EntityRecord;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;

import java.time.OffsetDateTime;
import java.util.Collection;
import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface EntityRecordRepository extends JpaRepository<EntityRecord, String>,
        JpaSpecificationExecutor<EntityRecord> {

    List<EntityRecord> findByIndustryIdAndEntityType(String industryId, String entityType);

    List<EntityRecord> findByIndustryIdAndEntityType(String industryId, String entityType, Pageable pageable);

    // Used by the client-facing list endpoint so result order is stable instead of
    // whatever order Postgres happens to return for an unordered scan.
    List<EntityRecord> findByIndustryIdAndEntityTypeOrderByCreatedAtAsc(String industryId, String entityType);

    List<EntityRecord> findByIndustryIdAndEntityTypeAndState(String industryId, String entityType, String state, Pageable pageable);

    List<EntityRecord> findByIndustryIdAndEntityTypeAndStateOrderByCreatedAtAsc(String industryId, String entityType, String state);

    // Native SQL ignores hibernate.default_schema, so the table is schema-qualified
    // (see db/migration/V1__init_entities.sql). This used to read `entity_records`, a
    // table that never existed -- every linkOnCreate lookup failed with a 500.
    @Query(value = "SELECT * FROM entities.entity WHERE industry_id = :industryId AND entity_type = :entityType AND state NOT IN :states ORDER BY random() LIMIT 1", nativeQuery = true)
    Optional<EntityRecord> findRandomByIndustryIdAndEntityTypeAndStateNotIn(@Param("industryId") String industryId, @Param("entityType") String entityType, @Param("states") Collection<String> states);

    // `NOT IN :states` with an empty collection is invalid/never matches in Postgres,
    // so an unfiltered random pick needs its own query.
    @Query(value = "SELECT * FROM entities.entity WHERE industry_id = :industryId AND entity_type = :entityType ORDER BY random() LIMIT 1", nativeQuery = true)
    Optional<EntityRecord> findRandomByIndustryIdAndEntityType(@Param("industryId") String industryId, @Param("entityType") String entityType);

    Optional<EntityRecord> findByIdAndIndustryIdAndEntityType(String id, String industryId, String entityType);

    /** FR-6.5: entity-to-entity links resolve only within the same industry. */
    Optional<EntityRecord> findByIdAndIndustryId(String id, String industryId);

    List<EntityRecord> findByIndustryIdAndEntityTypeInAndNextTransitionAtLessThanEqual(
            String industryId, Collection<String> entityTypes, OffsetDateTime now, Pageable pageable);

    long countByIndustryIdAndEntityTypeAndStateNotIn(String industryId, String entityType, Collection<String> states);

    List<EntityRecord> findByIndustryIdAndEntityTypeAndStateNotIn(String industryId, String entityType, Collection<String> states, Pageable pageable);
    List<EntityRecord> findByIndustryIdAndEntityTypeAndStateNotIn(String industryId, String entityType, Collection<String> states);
}
