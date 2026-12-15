package com.meridian.workflow.repository;

import com.meridian.workflow.domain.Incident;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

@Repository
public interface IncidentRepository extends JpaRepository<Incident, String> {

    Optional<Incident> findByIdAndIndustryId(String id, String industryId);

    List<Incident> findByIndustryIdAndStatus(String industryId, String status);

    Optional<Incident> findByIndustryIdAndAssetId(String industryId, String assetId);
}
