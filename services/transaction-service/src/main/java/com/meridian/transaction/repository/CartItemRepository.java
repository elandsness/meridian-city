package com.meridian.transaction.repository;

import com.meridian.transaction.domain.CartItem;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;

@Repository
public interface CartItemRepository extends JpaRepository<CartItem, String> {

    List<CartItem> findByIndustryIdAndCartId(String industryId, String cartId);

    void deleteByIndustryIdAndCartId(String industryId, String cartId);
}
