package com.meridian.entityengine.service;

import com.meridian.entityengine.config.EntityConfigLoader;
import com.meridian.entityengine.config.EntityDefinition;
import com.meridian.entityengine.domain.EntityRecord;
import com.meridian.entityengine.repository.EntityRecordRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.domain.Specification;

import java.util.List;
import java.util.NoSuchElementException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** The public track-by-reference lookup must never act as a list filter. */
class EntityLookupTest {

    private EntityRecordRepository repository;
    private EntityEngineService service;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        EntityDefinition def = new EntityDefinition();
        def.setDisplayName("Container");
        EntityDefinition.FieldDef number = new EntityDefinition.FieldDef();
        number.setType("enum");
        number.setUnique(true);
        EntityDefinition.FieldDef customer = new EntityDefinition.FieldDef();
        customer.setType("string");
        def.getFields().put("container_number", number);
        def.getFields().put("customer_id", customer);

        EntityConfigLoader loader = mock(EntityConfigLoader.class);
        when(loader.require("container")).thenReturn(def);
        repository = mock(EntityRecordRepository.class);
        service = new EntityEngineService(repository, null, loader, null, null, null, null, null);
    }

    @Test
    @SuppressWarnings("unchecked")
    void returnsTheSingleMatchByUniqueField() {
        EntityRecord record = EntityRecord.create("container", "ctr", "loaded");
        Page<EntityRecord> page = new PageImpl<>(List.of(record));
        when(repository.findAll(any(Specification.class), any(Pageable.class))).thenReturn(page);

        assertEquals(record, service.lookup("container", "container_number", "  tdwu 418226 3 "));
    }

    @Test
    @SuppressWarnings("unchecked")
    void noMatchIsNotFound() {
        when(repository.findAll(any(Specification.class), any(Pageable.class))).thenReturn(Page.empty());
        assertThrows(NoSuchElementException.class, () -> service.lookup("container", "id", "ctr-NOPE1"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void rejectsNonUniqueFieldsAndBlankValues() {
        assertThrows(IllegalArgumentException.class, () -> service.lookup("container", "customer_id", "cust-1"));
        assertThrows(IllegalArgumentException.class, () -> service.lookup("container", "not_a_field", "x"));
        assertThrows(IllegalArgumentException.class, () -> service.lookup("container", "id", "   "));
        verify(repository, never()).findAll(any(Specification.class), any(Pageable.class));
    }
}
