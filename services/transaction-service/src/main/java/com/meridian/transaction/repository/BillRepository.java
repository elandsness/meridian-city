package com.meridian.transaction.repository;

import com.meridian.transaction.domain.Bill;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

@Repository
public interface BillRepository extends JpaRepository<Bill, String> {

    Optional<Bill> findByIdAndIndustryId(String id, String industryId);
    List<Bill> findByIndustryIdAndIdentityIdOrderByIssuedAtDesc(String industryId, String identityId);

    List<Bill> findByIndustryIdAndIdentityIdAndStatusOrderByIssuedAtDesc(String industryId, String identityId, String status);

    long countByIndustryIdAndIdentityId(String industryId, String identityId);

    boolean existsByIndustryIdAndIdentityIdAndPeriod(String industryId, String identityId, String period);

    @Query("SELECT DISTINCT b.identityId FROM Bill b WHERE b.industryId = :industryId")
    List<String> findDistinctIdentityIds(@Param("industryId") String industryId);

    // R2: the quarterly scheduler bills every industry's bill-holders. A
    // scheduler thread has no request MDC, so the population must come from
    // the bills themselves, per industry -- each new Bill inherits its
    // identity's industry explicitly (no currentOrConfigured() on a timer).
    @Query("SELECT DISTINCT b.industryId, b.identityId FROM Bill b")
    List<Object[]> findDistinctIndustryIdentityPairs();
}
