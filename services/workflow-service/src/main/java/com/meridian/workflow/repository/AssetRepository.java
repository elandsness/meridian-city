package com.meridian.workflow.repository;

import com.meridian.workflow.domain.Asset;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

@Repository
public interface AssetRepository extends JpaRepository<Asset, String> {

    List<Asset> findByIndustryId(String industryId);

    Optional<Asset> findByIdAndIndustryId(String id, String industryId);

    List<Asset> findByIndustryIdAndAssetType(String industryId, String assetType);

    List<Asset> findByIndustryIdAndZoneId(String industryId, String zoneId);

    Optional<Asset> findByIndustryIdAndName(String industryId, String name);
}
