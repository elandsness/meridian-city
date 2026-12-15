package com.meridian.workflow.repository;

import com.meridian.workflow.domain.WorkOrder;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.time.OffsetDateTime;
import java.util.Collection;
import java.util.List;
import java.util.Optional;

@Repository
public interface WorkOrderRepository extends JpaRepository<WorkOrder, String> {

    Optional<WorkOrder> findByIdAndIndustryId(String id, String industryId);

    Optional<WorkOrder> findByIndustryIdAndRequestId(String industryId, String requestId);

    List<WorkOrder> findByIndustryIdAndStatus(String industryId, String status);

    List<WorkOrder> findByIndustryIdAndStatusInAndNextTransitionAtLessThanEqual(
            String industryId, Collection<String> statuses, OffsetDateTime cutoff);
}
