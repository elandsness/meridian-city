package com.meridian.transaction.repository;

import com.meridian.transaction.domain.Order;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;

@Repository
public interface OrderRepository extends JpaRepository<Order, String> {

    List<Order> findByIndustryIdAndIdentityIdOrderByCreatedAtDesc(String industryId, String identityId);

    Optional<Order> findByIdAndIndustryId(String id, String industryId);

    @Query("SELECT o FROM Order o WHERE o.industryId = :industryId AND o.status <> 'delivered' AND o.nextTransitionAt <= :now ORDER BY o.nextTransitionAt")
    List<Order> findByStatusNotAndNextTransitionAtLessThanEqual(@Param("industryId") String industryId, @Param("now") OffsetDateTime now);

    // R2: the fulfillment scheduler advances orders for EVERY industry -- a
    // scheduler thread has no request MDC, so filtering by the configured
    // industry would stall every non-default industry's orders forever.
    // Orders carry their correct industry_id from request-time creation.
    @Query("SELECT o FROM Order o WHERE o.status <> 'delivered' AND o.nextTransitionAt <= :now ORDER BY o.nextTransitionAt")
    List<Order> findDueOrders(@Param("now") OffsetDateTime now);

    @Query("SELECT DISTINCT o.identityId FROM Order o WHERE o.industryId = :industryId")
    List<String> findDistinctIdentityIds(@Param("industryId") String industryId);
}
