package com.meridian.transaction.domain;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.time.OffsetDateTime;
import java.util.UUID;

@Entity
@Table(schema = "transaction", name = "carts")
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class Cart {

    @Id
    private String id;

    /** FR-5.1/FR-5.3: the industry this row belongs to (install default at minimum). */
    @Column(name = "industry_id", nullable = false)
    private String industryId;

    @jakarta.persistence.PrePersist
    void stampIndustry() {
        if (industryId == null || industryId.isEmpty()) {
            industryId = com.meridian.industry.IndustryContext.currentOrConfigured();
        }
    }

    @Column(name = "identity_id")
    private String identityId;

    @Builder.Default
    private String status = "open";

    @Column(name = "created_at")
    private OffsetDateTime createdAt;

    @Column(name = "updated_at")
    private OffsetDateTime updatedAt;

    /** Factory — generates id like "cart-a1b2c". */
    public static Cart create(String identityId) {
        String shortId = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        OffsetDateTime now = OffsetDateTime.now();
        return Cart.builder()
                .id("cart-" + shortId)
                .identityId(identityId)
                .status("open")
                .createdAt(now)
                .updatedAt(now)
                .build();
    }
}
