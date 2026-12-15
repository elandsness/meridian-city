package com.meridian.journey.repository;

import com.meridian.journey.domain.Journey;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;

@Repository
public interface JourneyRepository extends JpaRepository<Journey, String> {

    Optional<Journey> findByIndustryIdAndEntityTypeAndRelatedId(String industryId, String entityType, String relatedId);

    Optional<Journey> findByIndustryIdAndEntityTypeAndUserId(String industryId, String entityType, String userId);

    List<Journey> findByIndustryIdAndEntityTypeOrderByCreatedAtDesc(String industryId, String entityType);

    List<Journey> findByIndustryIdAndEntityTypeAndStatus(String industryId, String entityType, String status);

    List<Journey> findByIndustryIdAndEntityTypeAndDirection(String industryId, String entityType, String direction);

    List<Journey> findByIndustryIdAndStatusOrderByCreatedAtDesc(String industryId, String status);

    List<Journey> findByIndustryIdOrderByCreatedAtDesc(String industryId);

    long countByIndustryIdAndStatusIn(String industryId, List<String> statuses);

    List<Journey> findByIndustryIdAndStatusInAndNextTransitionAtLessThanEqual(String industryId, List<String> statuses, OffsetDateTime now);
}